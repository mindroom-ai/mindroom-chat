#!/bin/bash
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo 'Not a disposable GitHub-hosted runner' >&2
  exit 1
fi

client=/opt/hca/hosted-compute-agent
found=false
for db in "$HOME/Library/Application Support/com.apple.TCC/TCC.db" '/Library/Application Support/com.apple.TCC/TCC.db'; do
  [[ -x "$client" ]] && sudo -n test -f "$db" || continue
  # Extend only the runner image's existing microphone authorization for its own agent.
  if granted=$(sudo -n sqlite3 -batch -bail "$db" 2>/dev/null <<SQL
.timeout 2000
INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version)
SELECT 'kTCCServiceAudioCapture', '$client', 1, 2, 4, 1 FROM access
WHERE service='kTCCServiceMicrophone' AND client='$client' AND client_type=1 AND auth_value=2
ON CONFLICT (service, client, client_type, indirect_object_identifier)
DO UPDATE SET auth_value=2, auth_reason=4;
SELECT changes() > 0;
SQL
  ) && [[ "$granted" == 1 ]]; then
    found=true
  fi
done
if [[ "$found" != true ]]; then
  echo 'Could not grant audio capture: expected a writable pre-authorized microphone entry for the GitHub-hosted runner agent' >&2
  exit 1
fi
sudo -n killall tccd || true
