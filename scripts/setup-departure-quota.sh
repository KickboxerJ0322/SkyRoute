#!/usr/bin/env bash
set -euo pipefail
project="${1:-jumpeicloud}"
# Run once in Cloud Shell before deploying the public service.
gcloud services enable firestore.googleapis.com --project="$project"
if ! gcloud firestore databases describe --database='(default)' --project="$project" >/dev/null 2>&1; then
  gcloud firestore databases create --database='(default)' --location=asia-northeast1 --type=firestore-native --project="$project"
fi
gcloud projects add-iam-policy-binding "$project" \
  --member="serviceAccount:skyroute-runtime@${project}.iam.gserviceaccount.com" \
  --role=roles/datastore.user --condition=None
