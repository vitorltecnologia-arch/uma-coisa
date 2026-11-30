#!/bin/bash
# Publica a API no Supabase (requer a CLI: https://supabase.com/docs/guides/cli).
#   ./scripts/deploy-supabase.sh <project-ref>
set -e
cd "$(dirname "$0")/.."
rm -rf supabase/functions/api/server && cp -r server supabase/functions/api/server
supabase functions deploy api --project-ref "$1" --no-verify-jwt
rm -rf supabase/functions/api/server
