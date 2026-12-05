import { setSafeHtml } from '../utils/safeHtml';
import { NightOverlay } from '../map/NightMode';
import { greatCirclePoints } from './liveGeometry';
import { shapePreviewRoute } from './routeShaping';
import { weatherWindDirection } from './weather';
import { flightPhaseLabel, remainingTimeLabel } from './presentation';
﻿import { AircraftController } from '../map/AircraftController';
import { RouteRenderer } from '../map/RouteRenderer';
import { SigmetLayer } from '../map/SigmetLayer';
import { Nowcast3DLayer } from '../map/Nowcast3DLayer';
import { CameraController } from '../map/CameraController';
import { DemoFlightProvider } from './DemoFlightProvider';
import { AeroApiFlightProvider, chooseRoute, toAnimationRoute } from './AeroApiFlightProvider';
import { LiveFlightInterpolator } from './LiveFlightInterpolator';
import { FlightAnimator } from './FlightAnimator';
import type { SkyRouteFlight, SkyRoutePosition, SkyRouteRoute, SkyRouteTrackPoint } from './liveTypes';
import { aircraftModelUrlForFlight, randomStartupAircraftModel } from './aircraftModel';
import type { FlightRoute, TelemetryData } from './types';
import { FlightPanel } from '../ui/FlightPanel';
import { FlightInfo, demoCommentary } from '../ui/FlightInfo';
import { PlaybackControls } from '../ui/PlaybackControls';
import { WeatherControls } from '../ui/WeatherControls';
import { MapControls } from '../ui/MapControls';
import { PanelVisibility } from '../ui/PanelVisibility';
import { LiveFlightView } from '../ui/LiveFlightView';
import { NowcastPanel, type NowcastAirport } from '../ui/NowcastPanel';
import { AIRCRAFT_SCALE_NORMAL, AIRCRAFT_SCALE_OVERVIEW } from '../config';
import { distanceBetween, bearingBetween } from '../utils/geo';

const element=(id:string)=>document.getElementById(id)!;
const errorText=(error:unknown)=>error instanceof Error?error.message:'API_UNAVAILABLE';
const escapeForAi=(value:unknown)=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
export class FlightExperience {
  private dataMode:'LIVE'|'DEMO'='LIVE';
  private viewMode:'LIVE'|'PREVIEW'|'REPLAY'='LIVE';
  private provider=new AeroApiFlightProvider();
  private demo=new DemoFlightProvider();
  private demoPanel=new FlightPanel(element('flight-panel-root'));
  private demoInfo=new FlightInfo(element('flight-info-root'));
  private selectedAirport='RJTT';
  private liveView=new LiveFlightView(element('flight-panel-root'),element('flight-info-root'),id=>void this.selectLive(id),icao=>void this.changeAirport(icao));
  private interpolator=new LiveFlightInterpolator();
  private selected:SkyRouteFlight|null=null;
  private route:SkyRouteRoute|null=null;
  private filed:SkyRouteRoute|null=null;
  private track:SkyRouteTrackPoint[]=[];
  private selectionAbort=new AbortController();
  private listAbort=new AbortController();
  private selectionTimer=0;
  private listTimer=0;
  private raf=0;
  private lastFrame=0;
  private lastTrackFetch=0;
  private lastPosition:SkyRoutePosition|null=null;
  // Fixed at the moment an ENROUTE flight is selected. Preview/Replay reuse
  // this point and never fetch a newer position.
  private selectionPositionAnchor:SkyRoutePosition|null=null;
  private currentTelemetry:TelemetryData|null=null;
  private autoPositionRefresh=false;
  private lastAiCommentary='';
  private lastAiModel='';
  private lastAiCreatedAt='';
  private ttsAudio:HTMLAudioElement|null=null;
  private speechUtterance:SpeechSynthesisUtterance|null=null;
  private ttsObjectUrl='';
  private loadingList=false;
  private animator:FlightAnimator;
  private playback:PlaybackControls;
  private controls:MapControls;
  private weatherControls:WeatherControls;
  private nightOverlay:NightOverlay;
  private playbackClock: { progress: number; time: number }[] = [];
  private aircraftModelManuallySelected=false;
  private statusLabel:HTMLElement;
  private mapStatus:HTMLElement;
  private routeLegend:HTMLElement;
  private nowcastPanel:NowcastPanel;
  private activeDemoRoute:FlightRoute|null=null;
  private activeAnimationRoute:FlightRoute|null=null;

  constructor(private aircraft:AircraftController,private camera:CameraController,private planned:RouteRenderer,private actual:RouteRenderer,private sigmet:SigmetLayer,private nowcast3D:Nowcast3DLayer, map:any) {
    this.mapStatus=document.createElement('div');
    this.mapStatus.id='flight-map-status';
    this.mapStatus.hidden=true;
    element('app').append(this.mapStatus);

    this.routeLegend=document.createElement('div');
    this.routeLegend.id='route-legend';
    this.routeLegend.hidden=true;
    setSafeHtml(this.routeLegend, '<span class="route-legend-title">ROUTE</span><span><i class="route-swatch actual"></i>実測 ACTUAL</span><span><i class="route-swatch filed"></i>予定 FILED</span><span><i class="route-swatch estimated"></i>推定 ESTIMATED</span>');
    element('app').append(this.routeLegend);

    const nowcastRoot=document.createElement('div');
    nowcastRoot.id='nowcast-panel';
    const weatherControlsRoot=document.createElement('div');
    weatherControlsRoot.className='weather-controls';
    const nowcastContent=document.createElement('div');
    nowcastContent.className='nowcast-content';
    nowcastRoot.append(weatherControlsRoot,nowcastContent);
    element('app').append(nowcastRoot);
    this.nowcastPanel=new NowcastPanel(nowcastContent);

    this.nightOverlay=new NightOverlay(element('map-container'),(mode,dark,time)=>this.weatherControls?.setNightState(mode,dark,time));
    this.animator=new FlightAnimator(t=>{
      if(this.dataMode==='LIVE'&&this.viewMode==='LIVE')return;
      this.updatePlaybackNight(t.progress);
      this.applyTelemetry(t);
      if(this.dataMode==='DEMO')this.demoInfo.updateTelemetry(t);
      else {
        this.liveView.updatePosition({latitude:t.lat,longitude:t.lng,altitudeMeters:t.altitude,heading:t.heading,groundSpeedKmh:t.speedKmh,timestamp:new Date().toISOString(),altitudeEstimated:true});
        this.liveView.updateTelemetry(t);
      }
      this.playback?.setProgress(t.progress);this.playback?.setPlayingState(this.animator.getIsPlaying(),this.animator.getDirection());
    });
    this.playback=new PlaybackControls(element('playback-container'),{
      onTogglePlay:()=>{this.animator.togglePlay();this.syncPlayback();},onToggleReverse:()=>{this.animator.toggleReverse();this.syncPlayback();},
      onRestart:()=>{this.animator.restart();this.syncPlayback();},onSpeedChange:speed=>this.animator.setSpeed(speed),onSeek:progress=>this.animator.seek(progress),
    });
    this.controls=new MapControls(element('map-controls-container'),{
      onMapModeChange:mode=>{map.mode=mode;},onCameraModeChange:mode=>{this.camera.setMode(mode);this.refreshCamera();},onAircraftModelChange:modelUrl=>this.setAircraftModel(modelUrl,true),
      onOffsetChange:heading=>{this.camera.setHeadingOffset(heading);this.refreshCamera();},onTiltChange:tilt=>{this.camera.setTilt(tilt);this.refreshCamera();},onRotateView:degrees=>this.camera.rotateOnce(degrees),
      onOpenMobileDepartures:()=>element('flight-panel-root').querySelector('.flight-panel')?.classList.toggle('open-mobile'),
    });
    this.weatherControls=new WeatherControls(weatherControlsRoot,{
      onNightModeChange:mode=>this.nightOverlay.setMode(mode),
      onSigmetToggle:enabled=>void this.toggleSigmet(enabled),
      onNowcastToggle:enabled=>void this.toggleNowcast(enabled),
      onNowcast3DTimeChange:mode=>this.nowcast3D.setTimeMode(mode),
      onNowcast3DLayerToggle:(layer,enabled)=>this.nowcast3D.setLayerEnabled(layer,enabled),
    });
    this.nightOverlay.setTime(Date.now());
    this.camera.onModeChange(mode=>{this.controls.setCameraMode(mode);this.aircraft.setScale(mode==='OVERVIEW'?AIRCRAFT_SCALE_OVERVIEW*this.camera.getOverviewScaleMultiplier():AIRCRAFT_SCALE_NORMAL);});
    this.sigmet.onStatusChange(status=>this.weatherControls.setSigmetState(status.enabled,status.message,status.count));
    // Weather layers are ON by default. They wait for a selected route/airports,
    // then fetch automatically as soon as the required context becomes available.
    void this.sigmet.setEnabled(true);
    this.weatherControls.setNowcastState(true,'出発・到着空港を選択すると自動取得');
    void this.nowcastPanel.setEnabled(true);
    this.nowcast3D.setEnabled(true);
    new PanelVisibility();
    document.addEventListener('skyroute-panel-visibility',(event)=>{
      const detail=(event as CustomEvent<{id:string;visible:boolean}>).detail;
      if(!detail)return;
      if(detail.id==='flight-map-status') {
        if(detail.visible&&this.currentTelemetry)this.updateMapStatus(this.currentTelemetry);
        else if(!detail.visible)this.mapStatus.hidden=true;
      }
      if(detail.id==='route-legend') {
        this.setRouteLegendVisible(detail.visible&&Boolean(
          this.activeAnimationRoute||this.route?.waypoints.length||this.track.length
        ));
      }
      if(detail.id==='nowcast-panel') {
        this.nowcastPanel.setPanelVisible(detail.visible);
      }
    });
    const toolbar=element('panel-visibility-controls');
    const modes=document.createElement('div');modes.className='data-mode-controls';
    setSafeHtml(modes, '<button id="data-live" aria-pressed="true">LIVE</button><button id="data-demo" aria-pressed="false">DEMO</button><span id="data-source-status" role="status">LIVE</span>');
    const toolbarItems=toolbar.querySelector('.panel-visibility-items') ?? toolbar;
    toolbarItems.append(modes);this.statusLabel=element('data-source-status');
    element('data-live').onclick=()=>void this.setMode('LIVE');element('data-demo').onclick=()=>void this.setMode('DEMO');
    const listHeader=document.querySelector<HTMLElement>('[data-panel-id="flight-panel-root"] .mobile-panel-card-title')!;
    const refresh=document.createElement('button');
    refresh.id='refresh-flights';refresh.type='button';refresh.textContent='更新';
    refresh.title='便一覧を取得（API通信が発生します）';
    refresh.onclick=()=>void this.refreshList();
    listHeader.append(refresh);
    const quotaLabel=document.createElement('span');
    quotaLabel.id='departure-quota';quotaLabel.setAttribute('role','status');
    quotaLabel.style.fontSize='11px';
    listHeader.after(quotaLabel);
    void this.updateDepartureQuota();
    const topBar=document.getElementById('top-app-bar')||toolbar;
    new ResizeObserver(()=>element('app').style.setProperty('--top-controls-height',topBar.getBoundingClientRect().height+'px')).observe(topBar);
    this.demoPanel.onSelect(id=>void this.selectDemo(id));
    window.addEventListener('pagehide',()=>this.stop());
  }
  async start() {await this.setMode('LIVE');this.showInitialHanedaScene();}
  private setAircraftModel(modelUrl:string,manual=false) {this.aircraft.setModel(modelUrl);this.controls.setAircraftModel(modelUrl);if(manual)this.aircraftModelManuallySelected=true;}
  private setAutomaticAircraftModel(modelUrl:string) {if(!this.aircraftModelManuallySelected)this.setAircraftModel(modelUrl);}
  private showInitialHanedaScene() {
    // Startup is deliberately API-free. Pick a bundled aircraft and park it on Haneda's apron.
    // Initialize the north-facing aircraft with its normal rear FOLLOW camera.
    const parked:TelemetryData={lat:35.5463558,lng:139.7833912,altitude:10,speedKmh:0,heading:0,pitch:0,roll:0,progress:0,distanceRemainingKm:0,totalDistanceKm:0,isClimbing:false,isDescent:false,flightPhase:'Landed'};
    this.currentTelemetry=parked;
    this.aircraft.setScale(AIRCRAFT_SCALE_NORMAL);
    this.setAircraftModel(randomStartupAircraftModel());
    this.aircraft.setVisible(true);
    this.aircraft.update(parked);
    this.camera.setMode('FOLLOW');
    // North-facing aircraft with its FOLLOW camera directly behind.
    this.camera.setHeadingOffset(0);
    this.camera.update(parked);
  }
  private updatePlaybackNight(progress:number) {
    const clock=this.playbackClock;
    if(!clock.length){this.nightOverlay.setTime(Date.now());return;}
    const index=clock.findIndex(point=>point.progress>=progress);
    if(index<=0){this.nightOverlay.setTime(index===0?clock[0].time:clock.at(-1)!.time);return;}
    const before=clock[index-1],after=clock[index];
    const fraction=(progress-before.progress)/Math.max(1e-9,after.progress-before.progress);
    this.nightOverlay.setTime(before.time+(after.time-before.time)*fraction);
  }
  private syncPlayback() {this.playback.setPlayingState(this.animator.getIsPlaying(),this.animator.getDirection());}
  private refreshCamera() {if(this.currentTelemetry)this.camera.update(this.currentTelemetry);}
  private applyTelemetry(t:TelemetryData) {
    this.currentTelemetry=t;
    this.aircraft.setVisible(true);
    this.aircraft.update(t);
    this.camera.update(t);
    this.updateMapStatus(t);
  }
  private updateMapStatus(t:TelemetryData) {
    const destination=this.activeAnimationRoute?.destination.code
      ?? this.selected?.destination.iata
      ?? this.selected?.destination.icao
      ?? '';
    if(!destination||this.mapStatus.classList.contains('panel-user-hidden')){this.mapStatus.hidden=true;return;}
    this.mapStatus.hidden=false;
    this.mapStatus.textContent=`${destination} · ${t.distanceRemainingKm.toFixed(0)} km · ${remainingTimeLabel(t.distanceRemainingKm,t.speedKmh)} · ${flightPhaseLabel(t.flightPhase)}`;
  }
  private setRouteLegendVisible(visible:boolean) {
    this.routeLegend.hidden=!visible||this.routeLegend.classList.contains('panel-user-hidden');
  }
  private async toggleSigmet(enabled:boolean) {
    const status=await this.sigmet.setEnabled(enabled);
    this.weatherControls.setSigmetState(status.enabled,status.message,status.count);
  }
  private async toggleNowcast(enabled:boolean) {
    this.nowcast3D.setEnabled(enabled);
    await this.nowcastPanel.setEnabled(enabled);
    this.weatherControls.setNowcastState(enabled,enabled?'出発・到着空港の現在/約60分後 + 3D雨/雷/竜巻':'NOWCAST OFF');
  }
  private toNowcastAirport(value:{code?:string;iata?:string|null;icao?:string;name?:string|null;lat?:number;lng?:number;latitude?:number|null;longitude?:number|null}):NowcastAirport|null {
    const lat=value.lat??value.latitude;
    const lng=value.lng??value.longitude;
    if(lat==null||lng==null||!Number.isFinite(lat)||!Number.isFinite(lng))return null;
    return {
      code:value.code??value.iata??value.icao??'AIRPORT',
      name:value.name??value.code??value.iata??value.icao??'Airport',
      lat,
      lng,
    };
  }
  private enablePlayback(enabled:boolean) {
    const root=element('playback-container');root.classList.toggle('playback-live',!enabled);
    root.querySelectorAll<HTMLButtonElement|HTMLInputElement>('button,input').forEach(el=>el.disabled=!enabled);
    root.setAttribute('aria-label',enabled?'Flight playback':'LIVE mode: choose Preview or Replay to use playback');
  }
  private cancelSelection() {
    this.selectionAbort.abort();this.selectionAbort=new AbortController();clearTimeout(this.selectionTimer);this.autoPositionRefresh=false;this.lastAiCommentary='';this.lastAiModel='';this.lastAiCreatedAt='';this.stopAiSpeech();cancelAnimationFrame(this.raf);this.raf=0;
    this.animator.pause();this.syncPlayback();this.interpolator.reset();this.lastPosition=null;this.selectionPositionAnchor=null;this.currentTelemetry=null;this.activeAnimationRoute=null;
    this.route=null;this.filed=null;this.track=[];this.activeDemoRoute=null;this.nightOverlay.setTime(Date.now());this.planned.clear();this.actual.clear();this.aircraft.setVisible(false);
    this.playback.clearRouteProfile();this.mapStatus.hidden=true;this.setRouteLegendVisible(false);this.sigmet.clearRoute();this.nowcastPanel.clear();this.nowcast3D.clear();
  }
  private stop() {this.cancelSelection();this.listAbort.abort();clearTimeout(this.listTimer);}
  async setMode(mode:'LIVE'|'DEMO') {
    this.stop();this.dataMode=mode;this.viewMode='LIVE';this.selected=null;this.listAbort=new AbortController();this.loadingList=false;
    element('data-live').setAttribute('aria-pressed',String(mode==='LIVE'));element('data-demo').setAttribute('aria-pressed',String(mode==='DEMO'));
    (element('refresh-flights') as HTMLButtonElement).disabled=mode==='DEMO';
    this.enablePlayback(mode==='DEMO');
    if(mode==='DEMO') {
      this.statusLabel.textContent='DEMO · Simulated flight';
      const departures=await this.demo.getDepartures();if(this.dataMode!=='DEMO')return;
      this.demoPanel.setDepartures(departures,departures[0].id);await this.selectDemo(departures[0].id);
    } else {
      setSafeHtml(element('flight-info-root'), '<div class="flight-info-hud live-empty">便を選択すると、実データの詳細と航路を表示します。</div>');
      this.liveView.setAirport(this.selectedAirport);this.liveView.showList([],'','空港を選択して「更新」を押すと便一覧を取得します。');this.statusLabel.textContent='LIVE';
    }
  }
  private async changeAirport(icao:string) {
    if(this.dataMode!=='LIVE'||icao===this.selectedAirport)return;
    this.selectedAirport=icao;
    this.cancelSelection();
    this.selected=null;
    this.liveView.setAirport(icao);
    setSafeHtml(element('flight-info-root'), '<div class="flight-info-hud live-empty">便を選択すると、実データの詳細と航路を表示します。</div>');
    this.listAbort.abort();this.listAbort=new AbortController();
    this.liveView.showList([],'','空港を選択して「更新」を押すと便一覧を取得します。');
    this.statusLabel.textContent='LIVE';
  }
  private async selectDemo(id:string) {
    this.cancelSelection();const signal=this.selectionAbort.signal;
    const route=await this.demo.getRoute(id);if(signal.aborted||this.dataMode!=='DEMO')return;
    const demoModels:Record<string,string>={
      'hnd-cts':'/models/b787_9_ana.glb',
      'hnd-itm':'/models/b737_800_jal.glb',
      'hnd-fuk':'/models/a350_900_jal.glb',
      'hnd-oka':'/models/a320_peach.glb',
    };
    this.setAircraftModel(demoModels[id] ?? '/models/skyroute_787_10.glb');
    this.aircraftModelManuallySelected=false;
    const demoWinds:Record<string,{departure:number;arrival:number}>={
      'hnd-cts':{departure:20,arrival:340},
      'hnd-itm':{departure:340,arrival:320},
      'hnd-fuk':{departure:190,arrival:340},
      'hnd-oka':{departure:180,arrival:30},
    };
    const winds=demoWinds[id]??{departure:340,arrival:320};
    const previewRoute=shapePreviewRoute(route,{
      departureWindDirectionDeg:winds.departure,
      arrivalWindDirectionDeg:winds.arrival,
    });
    const demoTime=(await this.demo.getDepartures()).find(flight=>flight.id===id)?.scheduledTime??'09:30';
    if(signal.aborted||this.dataMode!=='DEMO')return;
    const japanDate=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    const start=Date.parse(`${japanDate}T${demoTime}:00+09:00`);
    this.playbackClock=[{progress:0,time:start},{progress:1,time:start+route.durationSeconds*1000}];
    this.activeDemoRoute=route;
    this.activeAnimationRoute=previewRoute;
    const demoOriginNowcast=this.toNowcastAirport(route.origin);
    const demoDestinationNowcast=this.toNowcastAirport(route.destination);
    this.nowcastPanel.setAirports(demoOriginNowcast,demoDestinationNowcast);
    this.nowcast3D.setAirports(demoOriginNowcast,demoDestinationNowcast);
    this.demoPanel.setSelectedRoute(id);this.demoInfo.setRoute(route);this.demoInfo.setDemoWind(winds.departure,winds.arrival);
    this.planned.setRoute(previewRoute.waypoints,'ESTIMATED',true);this.camera.setRoute(previewRoute);this.sigmet.setRoute(previewRoute.waypoints);
    this.playback.setRouteProfile(previewRoute.waypoints);this.setRouteLegendVisible(true);
    this.lastAiCommentary=demoCommentary[id]??'';
    this.bindDemoActions();
    this.animator.setRoute(previewRoute);this.animator.play();this.syncPlayback();this.enablePlayback(true);
  }
  private bindDemoActions() {
    const root=element('flight-info-root');
    root.querySelector('#demo-live')?.addEventListener('click',()=>void this.setMode('LIVE'));
    root.querySelector('#demo-position')?.addEventListener('click',()=>{
      if(this.currentTelemetry)this.demoInfo.updateTelemetry(this.currentTelemetry);
      root.querySelector('#live-message')!.textContent='DEMO · 現在位置はシミュレーション上の位置です。';
    });
    const replay=()=>{this.animator.restart();this.animator.play();this.syncPlayback();};
    root.querySelector('#demo-preview')?.addEventListener('click',replay);
    root.querySelector('#demo-replay')?.addEventListener('click',replay);
    root.querySelector('#demo-ai')?.addEventListener('click',()=>void this.requestDemoAiCommentary());
    root.querySelector('#live-speak')?.addEventListener('click',()=>void this.speakAiCommentary());
    root.querySelector('#live-stop-speak')?.addEventListener('click',()=>this.stopAiSpeech());
  }
  private async updateDepartureQuota() {
    const label=element('departure-quota');
    try {
      const response=await fetch('/api/flights/departures/quota');
      if(!response.ok)throw new Error();
      this.provider.quota=await response.json();
      this.showDepartureQuota();
    } catch {label.textContent='本日の回数：取得不可';}
  }
  private showDepartureQuota() {
    const quota=this.provider.quota;
    if(quota)element('departure-quota').textContent=`本日 ${quota.used} / ${quota.limit}回（全利用者共通・日本時間）`;
  }
  private async refreshList() {
    if(this.dataMode!=='LIVE'||this.loadingList)return;
    clearTimeout(this.listTimer);this.loadingList=true;const signal=this.listAbort.signal;
    (element('refresh-flights') as HTMLButtonElement).disabled=true;
    try {
      await this.provider.getDepartures(signal,this.selectedAirport);if(signal.aborted)return;
      const result=this.provider.lastDepartures!;
      const flights=result.data.filter(f=>f.status==='ENROUTE'||Date.parse(f.scheduledDeparture||'')>=Date.now());
      this.liveView.showList(flights,this.selected?.id||'',result.warning?result.warning:result.stale?'LIVE DATA TEMPORARILY UNAVAILABLE · cached data':result.source==='mock'?'MOCK · 架空の検証データ（実際の運航情報ではありません）':'FlightAware · LIVE');
      this.updateSource(result.stale?' · cached data':'');
    } catch(error) {if(!signal.aborted){this.liveView.showList([],'','LIVE DATA TEMPORARILY UNAVAILABLE · '+(error instanceof Error&&error.message==='DEPARTURES_DAILY_LIMIT'?'本日の便一覧更新は上限5回に達しました。日本時間0時にリセットされます':errorText(error))+' · DEMOを利用できます');this.statusLabel.textContent='LIVE DATA TEMPORARILY UNAVAILABLE';}}
    finally {this.showDepartureQuota();if(!signal.aborted){this.loadingList=false;(element('refresh-flights') as HTMLButtonElement).disabled=false;}}
  }
  private updateSource(suffix='') {this.statusLabel.textContent=`${this.dataMode==='DEMO'?'DEMO':this.provider.source==='mock'?'MOCK':'● LIVE'}${this.viewMode==='LIVE'?'':' · '+this.viewMode}${suffix}`;}
  public async inspectLiveFlight(flight:SkyRouteFlight) {
    await this.selectLive(flight.id,flight);
  }
  private async selectLive(id:string,seed?:SkyRouteFlight) {
    this.cancelSelection();this.viewMode='LIVE';this.enablePlayback(false);this.updateSource();
    const listSeed=seed||this.provider.lastDepartures?.data.find(f=>f.id===id)||null;
    this.selected=listSeed;
    if(!this.selected)return;
    this.setAutomaticAircraftModel(aircraftModelUrlForFlight(this.selected));
    this.liveView.showFlight(this.selected,this.provider.source==='mock'?'MOCK':'LIVE');this.bindFlightActions();
    const signal=this.selectionAbort.signal;
    try {
      // The departures list already contains the fields needed for the normal
      // selection flow. Avoid a second paid flight-detail call unless this
      // flight was opened without a list/seed record.
      if(!listSeed){
        try {const detail=await this.provider.getFlight(id,signal);if(signal.aborted)return;this.selected=detail.data;this.setAutomaticAircraftModel(aircraftModelUrlForFlight(this.selected));}
        catch(error) {if(signal.aborted)return;this.liveView.setMessage(errorText(error));}
      }
      const [origin,destination]=await Promise.all([this.provider.resolveAirport(this.selected.origin,signal),this.provider.resolveAirport(this.selected.destination,signal)]);
      if(signal.aborted)return;this.selected={...this.selected,origin,destination};
      const liveOriginNowcast=this.toNowcastAirport(this.selected.origin);
      const liveDestinationNowcast=this.toNowcastAirport(this.selected.destination);
      this.nowcastPanel.setAirports(liveOriginNowcast,liveDestinationNowcast);
      this.nowcast3D.setAirports(liveOriginNowcast,liveDestinationNowcast);
      this.liveView.showFlight(this.selected,this.provider.source==='mock'?'MOCK':'LIVE');this.bindFlightActions();
      const [filed,track]=await Promise.allSettled([this.provider.getFiledRoute(id,signal),this.provider.getTrack(id,signal)]);
      if(signal.aborted)return;
      this.filed=filed.status==='fulfilled'?filed.value.data:null;this.track=track.status==='fulfilled'?track.value.data:[];this.lastTrackFetch=Date.now();
      this.rebuildRoutes();this.placeStationary();
      if(this.selected.status==='ENROUTE'){
        // Selecting a flying aircraft should immediately move the 3D scene to
        // its latest known position. This is a one-shot fetch; continued
        // updates remain manual to keep AeroAPI usage under control.
        await this.fetchPosition(signal,true,true);
        if(signal.aborted)return;
      } else {
        this.liveView.setMessage((this.route!.waypoints.length<2?'Route unavailable. ':'')+(this.selected.status==='CANCELLED'?'Cancelled · 飛行アニメーションは停止しています。':this.selected.status==='ARRIVED'?'Arrived':'Scheduled · Position not available yet.'));
      }
      if(!signal.aborted)this.scheduleSelection();
    } catch(error) {if(!signal.aborted){this.liveView.setMessage(errorText(error)+' · DEMOを利用できます');this.scheduleSelection();}}
  }
  private bindFlightActions() {
    const root=element('flight-info-root');
    root.querySelector('#live-return')!.addEventListener('click',()=>void this.returnLive());
    const positionButton=root.querySelector<HTMLButtonElement>('#live-refresh-position');
    if(positionButton){
      positionButton.disabled=true;
      positionButton.textContent='選択時位置';
      positionButton.title='現在位置は便一覧から便を選択した時に1回だけ取得します';
    }
    const autoButton=root.querySelector<HTMLButtonElement>('#live-auto-refresh');if(autoButton){autoButton.disabled=true;autoButton.title='AeroAPI節約のため自動更新は無効です';}
    root.querySelector('#live-preview')!.addEventListener('click',()=>void this.startPreview(false));
    root.querySelector('#live-replay')!.addEventListener('click',()=>void this.startPreview(true));
    root.querySelector('#live-ai')?.addEventListener('click',()=>void this.requestAiCommentary());
    root.querySelector('#live-speak')?.addEventListener('click',()=>void this.speakAiCommentary());
    root.querySelector('#live-stop-speak')?.addEventListener('click',()=>this.stopAiSpeech());
    this.syncAutoRefreshButton();
    this.restoreAiCommentary();
  }
  private syncAutoRefreshButton() {
    const button=element('flight-info-root').querySelector<HTMLButtonElement>('#live-auto-refresh');
    if(!button)return;
    button.setAttribute('aria-pressed',String(this.autoPositionRefresh));
    button.textContent=this.autoPositionRefresh?'自動更新 ON':'自動更新 OFF';
  }
  private restoreAiCommentary() {
    if(!this.lastAiCommentary)return;
    const root=element('flight-info-root');
    const panel=root.querySelector<HTMLElement>('#live-ai-commentary');
    const modelNote=root.querySelector<HTMLElement>('#live-ai-model-note');
    if(panel){
      panel.hidden=false;
      const plain=this.lastAiCommentary.replace(/\*\*/g,'');
      setSafeHtml(panel, `<div class="live-ai-text">${escapeForAi(plain).replace(/\n/g,'<br>')}</div>`);
    }
    if(modelNote){
      const created=this.lastAiCreatedAt?new Intl.DateTimeFormat('ja-JP',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(this.lastAiCreatedAt)):'';
      modelNote.hidden=false;
      modelNote.textContent=`AIモデル: ${this.lastAiModel}${created?' · 作成 '+created+' JST':''}`;
    }
  }
  private async speakAiCommentary() {
    if(!this.lastAiCommentary)return;
    this.stopAiSpeech();
    const button=element('flight-info-root').querySelector<HTMLButtonElement>('#live-speak');
    if(button){button.disabled=true;button.textContent='音声生成中…';}
    try {
      const response=await fetch('/api/tts',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:this.lastAiCommentary.replace(/\*\*/g,'')}),
      });
      if(!response.ok)throw new Error('TTS_UNAVAILABLE');
      const blob=await response.blob();
      this.ttsObjectUrl=URL.createObjectURL(blob);
      this.ttsAudio=new Audio(this.ttsObjectUrl);
      this.ttsAudio.onended=()=>this.stopAiSpeech(false);
      await this.ttsAudio.play();
    } catch {
      if('speechSynthesis' in window){
        this.speechUtterance=new SpeechSynthesisUtterance(this.lastAiCommentary);
        this.speechUtterance.lang='ja-JP';
        window.speechSynthesis.speak(this.speechUtterance);
        this.liveView.setMessage('端末の音声読み上げで再生しています。');
      } else this.liveView.setMessage('音声を再生できませんでした。');
    } finally {
      const current=element('flight-info-root').querySelector<HTMLButtonElement>('#live-speak');
      if(current){current.disabled=false;current.textContent='🔊 音声';}
    }
  }
  private stopAiSpeech(resetMessage=true) {
    if(this.ttsAudio){this.ttsAudio.pause();this.ttsAudio.currentTime=0;this.ttsAudio=null;}
    if(this.speechUtterance){window.speechSynthesis.cancel();this.speechUtterance=null;}
    if(this.ttsObjectUrl){URL.revokeObjectURL(this.ttsObjectUrl);this.ttsObjectUrl='';}
    if(resetMessage&&this.lastAiCommentary)this.liveView.setMessage('音声を停止しました。');
  }
  private async requestDemoAiCommentary() {
    const route=this.activeDemoRoute;
    if(!route)return;
    const root=element('flight-info-root');
    const button=root.querySelector<HTMLButtonElement>('#demo-ai');
    const panel=root.querySelector<HTMLElement>('#live-ai-commentary');
    if(!button||!panel)return;
    button.disabled=true;button.textContent='AI解析中…';panel.hidden=false;
    panel.textContent='DEMO航路と現在のSIGMET・NOWCASTをGeminiで解析しています…';
    const [sigmetResult,nowcastResult]=await Promise.allSettled([
      this.sigmet.getCommentaryContext(),
      this.nowcastPanel.getCommentaryContext(),
    ]);
    const sigmet=sigmetResult.status==='fulfilled'?sigmetResult.value:null;
    const nowcast=nowcastResult.status==='fulfilled'?nowcastResult.value:null;
    const payload={
      observedAt:new Date().toISOString(),
      demo:true,
      simulationNotice:'Flight route, position, altitude and speed are simulated. SIGMET and NOWCAST are current real-world data.',
      flight:{
        id:route.id,
        flightNumber:route.flightNumber,
        airline:route.airline,
        aircraftType:route.aircraftType,
        status:'DEMO',
        origin:route.origin,
        destination:route.destination,
      },
      currentPosition:this.currentTelemetry?{
        latitude:this.currentTelemetry.lat,
        longitude:this.currentTelemetry.lng,
        altitudeMeters:this.currentTelemetry.altitude,
        heading:this.currentTelemetry.heading,
        groundSpeedKmh:this.currentTelemetry.speedKmh,
      }:null,
      currentDerived:this.currentTelemetry?{
        distanceRemainingKm:this.currentTelemetry.distanceRemainingKm,
        flightPhase:this.currentTelemetry.flightPhase,
      }:null,
      route:{
        selectedType:'ESTIMATED',
        filedRouteAvailable:false,
        actualTrackPointCount:0,
        simulatedWaypoints:route.waypoints,
      },
      weather:null,
      sigmet,
      nowcast,
    };
    try{
      const response=await fetch('/api/ai/flight-commentary',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      });
      const body=await response.json();
      if(!response.ok)throw new Error(body.error||'AI_UNAVAILABLE');
      this.lastAiCommentary=String(body.text||'');
      this.lastAiModel=String(body.model||'');
      this.lastAiCreatedAt=new Date().toISOString();
      this.restoreAiCommentary();
    }catch{
      panel.textContent='AI解説を取得できませんでした。';
    }finally{
      button.disabled=false;button.textContent='AI解説';
    }
  }

  private async requestAiCommentary() {
    if(!this.selected)return;
    const root=element('flight-info-root');
    const button=root.querySelector<HTMLButtonElement>('#live-ai');
    const panel=root.querySelector<HTMLElement>('#live-ai-commentary');
    if(!button||!panel)return;
    button.disabled=true;button.textContent='AI解析中…';panel.hidden=false;panel.textContent='運航・METAR・TAF・SIGMET・NOWCASTをGeminiで解析しています…';
    const sample=<T>(items:T[],max=28)=>items.length<=max?items:Array.from({length:max},(_,i)=>items[Math.round(i*(items.length-1)/(max-1))]);
    // Capture the selected flight and position before asynchronous weather requests.
    const signal=this.selectionAbort.signal;
    const selected=this.selected;
    const observedAt=new Date().toISOString();
    const position=this.lastPosition?{...this.lastPosition}:null;
    const viewMode=this.viewMode;
    const derived=this.currentTelemetry?{flightPhase:this.currentTelemetry.flightPhase}:null;
    const routeContext={
      selectedType:this.route?.type??null,
      filedRouteAvailable:!!this.filed?.waypoints.length,
      textualRoute:selected.filedRouteText??null,
      actualTrackPointCount:this.track.length,
      filedWaypoints:this.filed?sample(this.filed.waypoints):[],
      actualTrack:sample(this.track),
    };
    const isCurrent=()=>!signal.aborted&&this.selected===selected&&this.viewMode===viewMode;
    let weather:{origin:unknown;destination:unknown}={origin:null,destination:null};
    try {
      const originCode=selected.origin.icao;
      const destinationCode=selected.destination.icao;
      const [originWeather,destinationWeather,originForecast,destinationForecast]=await Promise.allSettled([
        originCode?this.provider.getWeather(originCode):Promise.resolve(null),
        destinationCode?this.provider.getWeather(destinationCode):Promise.resolve(null),
        originCode?this.provider.getForecast(originCode):Promise.resolve(null),
        destinationCode?this.provider.getForecast(destinationCode):Promise.resolve(null),
      ]);
      const originObservation=originWeather.status==='fulfilled'&&originWeather.value?originWeather.value.data:null;
      const destinationObservation=destinationWeather.status==='fulfilled'&&destinationWeather.value?destinationWeather.value.data:null;
      const originTaf=originForecast.status==='fulfilled'&&originForecast.value?originForecast.value.data:null;
      const destinationTaf=destinationForecast.status==='fulfilled'&&destinationForecast.value?destinationForecast.value.data:null;
      weather={
        origin:{
          metar:originObservation?{...originObservation,windDirectionDeg:weatherWindDirection(originObservation)}:null,
          taf:originTaf,
        },
        destination:{
          metar:destinationObservation?{...destinationObservation,windDirectionDeg:weatherWindDirection(destinationObservation)}:null,
          taf:destinationTaf,
        },
      };
    } catch {}
    if(!isCurrent()){button.disabled=false;button.textContent='AI解説';return;}
    const [sigmetResult,nowcastResult]=await Promise.allSettled([
      this.sigmet.getCommentaryContext(),
      this.nowcastPanel.getCommentaryContext(),
    ]);
    const sigmet=sigmetResult.status==='fulfilled'?sigmetResult.value:null;
    const nowcast=nowcastResult.status==='fulfilled'?nowcastResult.value:null;
    if(!isCurrent()){button.disabled=false;button.textContent='AI解説';return;}
    const payload={
      observedAt,
      flight:selected,
      currentPosition:position,
      currentDerived:derived,
      route:routeContext,
      weather,
      sigmet,
      nowcast,
    };
    try {
      const response=await fetch('/api/ai/flight-commentary',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal,
      });
      const body=await response.json();
      if(!isCurrent()){button.disabled=false;button.textContent='AI解説';return;}
      if(!response.ok)throw new Error(body.error||'AI_UNAVAILABLE');
      this.lastAiCommentary=String(body.text||'');
      this.lastAiModel=String(body.model||'');
      this.lastAiCreatedAt=new Date().toISOString();
      this.restoreAiCommentary();
    } catch(error) {
      if(!isCurrent()){button.disabled=false;button.textContent='AI解説';return;}
      const code=error instanceof Error?error.message:'AI_UNAVAILABLE';
      panel.textContent=code==='AI_NOT_CONFIGURED'
        ?'Gemini APIキーがまだ設定されていません。設定後、このボタンから解説できます。'
        :code==='AI_RATE_LIMIT'?'Gemini APIの利用上限に達しています。時間をおいて再試行してください。'
        :'AI解説を取得できませんでした。';
    } finally {button.disabled=false;button.textContent='AI解説';}
  }
  private rebuildRoutes() {
    if(!this.selected)return;
    this.route=chooseRoute(this.selected,this.filed,this.track);
    const waypoints=this.route.waypoints.map(p=>({lat:p.latitude,lng:p.longitude,altitude:p.altitudeMeters}));
    this.actual.setRoute(this.track.filter(p=>p.altitudeMeters!==null).map(p=>({lat:p.latitude,lng:p.longitude,altitude:p.altitudeMeters!})),'ACTUAL');
    if(waypoints.length>=2&&!this.currentTelemetry)this.camera.setRoute(toAnimationRoute(this.selected,this.route));
    this.liveView.setRoute(waypoints.length>=2?this.route.type:null,this.track.length>=2);
    if(waypoints.length>=2)this.sigmet.setRoute(waypoints);else this.sigmet.clearRoute();
    this.setRouteLegendVisible(waypoints.length>=2||this.track.length>=2);
    if(waypoints.length>=2)this.playback.setRouteProfile(toAnimationRoute(this.selected,this.route).waypoints);
    this.drawRemainingRoute();
    const cancelled=this.selected.status==='CANCELLED';
    (element('live-preview') as HTMLButtonElement).disabled=cancelled||waypoints.length<2;
    (element('live-replay') as HTMLButtonElement).disabled=cancelled||this.track.filter(p=>p.altitudeMeters!==null).length<2;
    if(waypoints.length<2)this.liveView.setMessage('Route unavailable. Position tracking can continue.');
    this.debug();
  }
  private drawRemainingRoute() {
    if(!this.route)return;
    let points=this.route.type==='ACTUAL'?[]:this.route.waypoints.map(p=>({lat:p.latitude,lng:p.longitude,altitude:p.altitudeMeters}));
    if(this.lastPosition&&points.length>1&&this.lastPosition.altitudeMeters!==null) {
      const current={lat:this.lastPosition.latitude,lng:this.lastPosition.longitude,altitude:this.lastPosition.altitudeMeters};
      const nearest=points.reduce((best,p,i)=>distanceBetween(current,p)<distanceBetween(current,points[best])?i:best,0);
      points=[current,...points.slice(nearest+1)];
    }
    if(this.route.type==='ACTUAL'&&this.lastPosition&&this.selected) {
      const origin={...this.selected.origin,latitude:this.lastPosition.latitude,longitude:this.lastPosition.longitude,altitudeMeters:this.lastPosition.altitudeMeters};
      points=greatCirclePoints(origin,this.selected.destination).map(p=>({lat:p.latitude,lng:p.longitude,altitude:p.altitudeMeters}));
      this.planned.setRoute(points,'ESTIMATED');
      if(points.length>=2)this.liveView.setRoute('ESTIMATED',true);
    } else this.planned.setRoute(points,this.route.type);
  }
  private placeStationary() {
    if(!this.selected||this.viewMode!=='LIVE')return;
    if(this.selected.status==='ENROUTE'){if(!this.lastPosition)this.aircraft.setVisible(false);return;}
    const airport=this.selected.status==='ARRIVED'?this.selected.destination:this.selected.origin;
    if(airport.latitude!==null&&airport.longitude!==null&&airport.altitudeMeters!==null) {
      this.applyPosition({latitude:airport.latitude,longitude:airport.longitude,altitudeMeters:airport.altitudeMeters+5,groundSpeedKmh:null,heading:null,timestamp:new Date().toISOString(),altitudeEstimated:true},false);
    } else this.aircraft.setVisible(false);
    this.liveView.updatePosition(null);
  }
  private async fetchPosition(signal:AbortSignal,focusImmediately=false,captureSelectionAnchor=false) {
    if(!this.selected||this.selected.status!=='ENROUTE'||this.viewMode!=='LIVE')return;
    if(!this.lastPosition)this.liveView.setMessage('現在位置を取得しています…');
    try {
      const result=await this.provider.getPosition(this.selected.id,signal);if(signal.aborted)return;
      const fallback=this.track.length?this.track.at(-1)??null:null;
      if(!result.data&&!fallback) {
        this.liveView.setMessage('現在位置を取得できませんでした。便一覧からこの便を選び直すと再取得します。');
        return;
      }
      let next=result.data??fallback!;
      if(next.heading===null) {
        const previous=this.lastPosition||this.track.filter(p=>Date.parse(p.timestamp)<Date.parse(next.timestamp)).at(-1);
        if(previous&&distanceBetween({lat:previous.latitude,lng:previous.longitude},{lat:next.latitude,lng:next.longitude})>1)
          next={...next,heading:bearingBetween({lat:previous.latitude,lng:previous.longitude},{lat:next.latitude,lng:next.longitude})};
      }
      const accepted=this.interpolator.push(next);
      if(accepted){
        this.lastPosition=next;
        if(captureSelectionAnchor)this.selectionPositionAnchor={...next};
        // On first selection, do not wait for the animation frame before
        // repositioning the aircraft/camera. This makes ENROUTE selection
        // visibly jump to the live aircraft just like scheduled flights jump
        // to their departure airport.
        if(focusImmediately)this.applyPosition(next,true);
      }
      this.drawRemainingRoute();
      const age=Date.now()-Date.parse(next.timestamp);
      const fallbackUsed=!result.data&&Boolean(fallback);
      this.liveView.setMessage(
        fallbackUsed
          ?'最新の航跡位置を便選択時の基準位置として表示しています。'
          :result.stale
            ?'LIVE DATA TEMPORARILY UNAVAILABLE · showing last position'
            :age>120000
              ?'Position is older than 2 minutes.'
              :this.autoPositionRefresh
                ?'Live position · 自動更新 ON（1分ごと）'
                :'Live position · 便選択時の固定位置'
      );
      this.updateSource(result.stale?' · cached position':'');
      if(!this.raf)this.animateLive();
      this.debug();
    } catch(error) {
      if(signal.aborted)return;
      const fallback=this.track.length?this.track.at(-1)??null:null;
      if(fallback){
        if(this.interpolator.push(fallback)){
          this.lastPosition=fallback;
          if(captureSelectionAnchor)this.selectionPositionAnchor={...fallback};
          if(focusImmediately)this.applyPosition(fallback,true);
        }
        this.drawRemainingRoute();
        if(!this.raf)this.animateLive();
        this.liveView.setMessage('現在位置APIを取得できないため、最新の航跡位置を便選択時の基準位置として表示しています。');
        this.debug();
        return;
      }
      this.liveView.setMessage('LIVE DATA TEMPORARILY UNAVAILABLE · '+errorText(error));
    }
  }
  private animateLive=()=>{
    this.raf=requestAnimationFrame(this.animateLive);
    if(performance.now()-this.lastFrame<30)return;this.lastFrame=performance.now();
    const p=this.interpolator.sample();if(p)this.applyPosition(p,true);
  };
  private applyPosition(p:SkyRoutePosition,updateHud:boolean) {
    this.nightOverlay.setTime(Date.parse(p.timestamp));
    if(p.altitudeMeters===null){this.aircraft.setVisible(false);if(updateHud)this.liveView.updatePosition(p);return;}
    const destination=this.selected?.destination;
    const remaining=destination?.latitude!=null&&destination.longitude!=null?distanceBetween({lat:p.latitude,lng:p.longitude},{lat:destination.latitude,lng:destination.longitude})/1000:0;
    const altitudeChange=(p.altitudeChange??'').toUpperCase();
    const phase:TelemetryData['flightPhase']=p.altitudeMeters<300&&this.selected?.status==='ARRIVED'?'Landed'
      :this.selected?.status!=='ENROUTE'&&p.altitudeMeters<500?'Takeoff'
      :remaining<35&&p.altitudeMeters<2500?'Approach'
      :altitudeChange==='C'?'Climb'
      :altitudeChange==='D'?'Descent'
      :'Cruise';
    const telemetry:TelemetryData={lat:p.latitude,lng:p.longitude,altitude:p.altitudeMeters,speedKmh:p.groundSpeedKmh??0,heading:p.heading??this.currentTelemetry?.heading??0,pitch:0,roll:0,
      progress:0,distanceRemainingKm:remaining,totalDistanceKm:remaining,isClimbing:phase==='Climb',isDescent:phase==='Descent'||phase==='Approach',flightPhase:phase};
    this.activeAnimationRoute=null;
    this.applyTelemetry(telemetry);
    if(updateHud){this.liveView.updatePosition(p);this.liveView.updateTelemetry(telemetry);}
  }
  private scheduleSelection() {
    clearTimeout(this.selectionTimer);
    if(this.autoPositionRefresh&&this.selected&&!['ARRIVED','CANCELLED'].includes(this.selected.status)&&this.viewMode==='LIVE')
      this.selectionTimer=window.setTimeout(()=>void this.pollSelection(),60000);
  }
  private async pollSelection() {
    if(!this.selected||this.viewMode!=='LIVE')return;
    const signal=this.selectionAbort.signal,id=this.selected.id;
    try {
      const detail=await this.provider.getFlight(id,signal);if(signal.aborted)return;
      this.selected={...detail.data,origin:this.selected.origin,destination:this.selected.destination};
      this.setAutomaticAircraftModel(aircraftModelUrlForFlight(this.selected));
      if(this.selected.status!=='ENROUTE') {cancelAnimationFrame(this.raf);this.raf=0;this.interpolator.reset();this.lastPosition=null;}
      {this.liveView.showFlight(this.selected,this.provider.source==='mock'?'MOCK':'LIVE');this.bindFlightActions();this.rebuildRoutes();this.placeStationary();}
      if(this.selected.status!=='ENROUTE')this.liveView.setMessage(this.selected.status==='CANCELLED'?'Cancelled':this.selected.status==='ARRIVED'?'Arrived':'Scheduled / Position not available yet.');
      if(this.selected.status==='ENROUTE') {
        await this.fetchPosition(signal);if(signal.aborted)return;
        if(Date.now()-this.lastTrackFetch>=180000) {
          const result=await this.provider.getTrack(id,signal);if(signal.aborted)return;
          this.track=result.data;this.lastTrackFetch=Date.now();this.rebuildRoutes();
        }
      } else if(this.selected.status==='ARRIVED') {
        cancelAnimationFrame(this.raf);this.raf=0;const result=await this.provider.getTrack(id,signal);if(signal.aborted)return;
        this.track=result.data;this.rebuildRoutes();this.placeStationary();this.liveView.setMessage('Arrived');
      }
    } catch(error) {if(!signal.aborted)this.liveView.setMessage('LIVE DATA TEMPORARILY UNAVAILABLE · '+errorText(error));}
    finally {if(!signal.aborted)this.scheduleSelection();}
  }
  private async startPreview(replay:boolean) {
    const selected=this.selected;
    const currentRoute=this.route;
    const filed=this.filed;
    if(!selected||selected.status==='CANCELLED'||!currentRoute)return;

    // The flight-selection position is the immutable boundary for both
    // directions: Preview starts here, Replay ends here. No position API call
    // occurs when either playback button is pressed.
    const previewPosition=this.selectionPositionAnchor??this.lastPosition;

    let route:SkyRouteRoute;
    this.playbackClock=[];

    if(replay) {
      const anchor=previewPosition;
      let replayTrack=this.track.filter(point=>point.altitudeMeters!==null);
      if(anchor){
        const anchorMs=Date.parse(anchor.timestamp);
        if(Number.isFinite(anchorMs)){
          replayTrack=replayTrack.filter(point=>Date.parse(point.timestamp)<=anchorMs);
        }
        if(anchor.altitudeMeters!==null){
          const tail=replayTrack.at(-1);
          const tailDistance=tail
            ?distanceBetween(
              {lat:tail.latitude,lng:tail.longitude},
              {lat:anchor.latitude,lng:anchor.longitude},
            )
            :Infinity;
          if(!tail||tailDistance>20||Date.parse(tail.timestamp)!==anchorMs){
            replayTrack=[...replayTrack,{...anchor}];
          }else{
            replayTrack=[...replayTrack.slice(0,-1),{...anchor}];
          }
        }
      }
      if(replayTrack.length<2){
        this.liveView.setMessage('便選択時点までのReplay trackが不足しています。');
        return;
      }
      const distances=[0];
      for(let i=1;i<replayTrack.length;i++)distances.push(distances[i-1]+Math.max(10,distanceBetween(
        {lat:replayTrack[i-1].latitude,lng:replayTrack[i-1].longitude},
        {lat:replayTrack[i].latitude,lng:replayTrack[i].longitude})));
      this.playbackClock=replayTrack.map((point,i)=>({progress:distances[i]/distances.at(-1)!,time:Date.parse(point.timestamp)}));
      route={
        type:'ACTUAL',
        altitudeEstimated:replayTrack.some(point=>point.altitudeEstimated),
        waypoints:replayTrack.map(point=>({
          latitude:point.latitude,
          longitude:point.longitude,
          altitudeMeters:point.altitudeMeters!,
          altitudeEstimated:point.altitudeEstimated,
        })),
      };
    } else if(filed&&filed.waypoints.length>=2) {
      // Preview uses current position + the remaining FILED waypoints.
      route=filed;
      if(previewPosition&&previewPosition.altitudeMeters!==null) {
        const current={
          latitude:previewPosition.latitude,
          longitude:previewPosition.longitude,
          altitudeMeters:previewPosition.altitudeMeters,
          altitudeEstimated:previewPosition.altitudeEstimated,
        };
        const nearest=filed.waypoints.reduce((best,p,i)=>{
          const d=distanceBetween(
            {lat:current.latitude,lng:current.longitude},
            {lat:p.latitude,lng:p.longitude},
          );
          const bestD=distanceBetween(
            {lat:current.latitude,lng:current.longitude},
            {lat:filed.waypoints[best].latitude,lng:filed.waypoints[best].longitude},
          );
          return d<bestD?i:best;
        },0);
        const remaining=[current,...filed.waypoints.slice(nearest+1)];
        route={type:'FILED',waypoints:remaining,altitudeEstimated:remaining.some(p=>p.altitudeEstimated)};
      }
    } else {
      // No filed route is available: Preview uses a synthetic great-circle route,
      // never the recorded ACTUAL track.
      const origin=previewPosition
        ?{...selected.origin,latitude:previewPosition.latitude,longitude:previewPosition.longitude,altitudeMeters:previewPosition.altitudeMeters}
        :selected.origin;
      const waypoints=greatCirclePoints(origin,selected.destination);
      route={type:'ESTIMATED',waypoints,altitudeEstimated:waypoints.some(p=>p.altitudeEstimated)};
    }

    if(route.waypoints.length<2)return;
    this.selectionAbort.abort();this.selectionAbort=new AbortController();clearTimeout(this.selectionTimer);cancelAnimationFrame(this.raf);this.raf=0;
    this.viewMode=replay?'REPLAY':'PREVIEW';this.updateSource();element('live-view-mode').textContent=this.viewMode;
    this.liveView.setMessage(replay?'Recorded track replay · not the current position':'Simulated flight · not the current position');
    let departureWind:number|null=null,arrivalWind:number|null=null;
    if(route.type!=='ACTUAL') {
      const [originWeather,destinationWeather]=await Promise.allSettled([
        selected.origin.icao?this.provider.getWeather(selected.origin.icao):Promise.resolve(null),
        selected.destination.icao?this.provider.getWeather(selected.destination.icao):Promise.resolve(null),
      ]);
      if(this.selected?.id!==selected.id)return;
      departureWind=originWeather.status==='fulfilled'&&originWeather.value?weatherWindDirection(originWeather.value.data):null;
      arrivalWind=destinationWeather.status==='fulfilled'&&destinationWeather.value?weatherWindDirection(destinationWeather.value.data):null;
    }
    const animationBase=toAnimationRoute(selected,route);
    const animationRoute=route.type==='ACTUAL'
      ?animationBase
      :shapePreviewRoute(animationBase,{
        departure:!previewPosition,
        arrival:true,
        departureWindDirectionDeg:departureWind,
        arrivalWindDirectionDeg:arrivalWind,
      });
    if(!replay){
      const start=Date.parse(previewPosition?.timestamp??selected.actualDeparture??selected.estimatedDeparture??selected.scheduledDeparture??'');
      const departure=Number.isFinite(start)?start:Date.now();
      const arrival=Date.parse(selected.estimatedArrival??selected.scheduledArrival??'');
      this.playbackClock=[{progress:0,time:departure},{progress:1,time:Number.isFinite(arrival)&&arrival>departure?arrival:departure+animationRoute.durationSeconds*1000}];
    }
    this.activeAnimationRoute=animationRoute;
    this.sigmet.setRoute(animationRoute.waypoints);
    this.planned.setRoute(route.type==='ACTUAL'?[]:animationRoute.waypoints,route.type,true);
    this.playback.setRouteProfile(animationRoute.waypoints);this.setRouteLegendVisible(true);
    this.enablePlayback(true);this.camera.setRoute(animationRoute);
    this.animator.setRoute(animationRoute);this.animator.play();this.syncPlayback();
  }

  private async returnLive() {
    if(!this.selected)return;
    this.selectionAbort.abort();this.selectionAbort=new AbortController();clearTimeout(this.selectionTimer);cancelAnimationFrame(this.raf);this.raf=0;
    this.animator.pause();this.syncPlayback();this.viewMode='LIVE';this.enablePlayback(false);this.interpolator.reset();this.activeAnimationRoute=null;this.mapStatus.hidden=true;this.aircraft.setVisible(false);
    this.currentTelemetry=null;
    this.lastPosition=this.selectionPositionAnchor?{...this.selectionPositionAnchor}:null;
    this.updateSource();element('live-view-mode').textContent=this.provider.source==='mock'?'MOCK':'LIVE';
    this.rebuildRoutes();
    if(this.selected.status==='ENROUTE'&&this.selectionPositionAnchor){
      const anchor={...this.selectionPositionAnchor};
      this.interpolator.push(anchor);
      this.lastPosition=anchor;
      this.applyPosition(anchor,true);
      this.drawRemainingRoute();
      this.liveView.setMessage('便選択時の位置を表示しています。位置を再取得する場合は便一覧から選び直してください。');
      if(!this.raf)this.animateLive();
    }else{
      this.placeStationary();
    }
  }
  private debug() {this.liveView.debug({source:this.provider.source,flightId:this.selected?.id,routeType:this.route?.type,trackPoints:this.track.length,
    positionAgeSeconds:this.lastPosition?Math.round((Date.now()-Date.parse(this.lastPosition.timestamp))/1000):null,
    altitudeSource:this.lastPosition?.altitudeEstimated?'estimated':this.lastPosition?.altitudeMeters!=null?'reported':'unavailable',lastPositionUpdate:this.lastPosition?.timestamp});}
}

