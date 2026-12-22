#!/bin/bash
# GitHub-hosted disposable runner only; do not run on a personal Mac.
set -euo pipefail
if [[ "$GITHUB_ACTIONS" != true || "$RUNNER_ENVIRONMENT" != github-hosted ]]; then
  echo 'Not a disposable GitHub-hosted runner' >&2
  exit 1
fi
client=/opt/hca/hosted-compute-agent
# This is the runner image's pre-authorized microphone client. Check the actual
# requesting/responsible attribution for AudioCapture in the capture run's TCC log.
test -x "$client"
for db in "$HOME/Library/Application Support/com.apple.TCC/TCC.db" '/Library/Application Support/com.apple.TCC/TCC.db'; do
  test -f "$db" || sudo test -f "$db" || continue
  echo "== $db"
  scope=system; if [[ "$db" == "$HOME/"* ]]; then scope=user; fi
  if result=$(sudo sqlite3 -batch -bail "$db" 2>&1 <<SQL
.timeout 2000
INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version)
VALUES ('kTCCServiceAudioCapture', '$client', 1, 2, 4, 1)
ON CONFLICT (service, client, client_type, indirect_object_identifier)
DO UPDATE SET auth_value=2, auth_reason=4;
SELECT service, client, client_type, auth_value FROM access
WHERE client='$client' AND service IN ('kTCCServiceAudioCapture', 'kTCCServiceMicrophone');
SQL
  ); then
    echo "::notice title=TCC grant::$scope: ${result//$'\n'/; }"
  else
    echo "::warning title=TCC write failed::$db: $result"
  fi
done
sudo killall tccd || true
