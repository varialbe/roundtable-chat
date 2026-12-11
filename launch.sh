#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
export PATH="$HOME/.local/bin:$HOME/bin:$PATH"
state="${XDG_STATE_HOME:-$HOME/.local/state}/roundtable-chat"
umask 077
mkdir -p "$state"
exec 9>"$state/launch.lock"
flock 9

show_error() {
    printf '%s\n' "$1" >&2
    if command -v notify-send >/dev/null 2>&1; then
        notify-send 'AI Groupchat · Roundtable' "$1" || true
    fi
    exit 1
}

node_binary=$(command -v node) || show_error 'Roundtable needs Node.js 22 or newer.'
port=${PORT:-$(cd "$root" && "$node_binary" -p 'require("./config.json").port')}
url="http://localhost:$port"
healthy() {
    curl --silent --fail --max-time 1 --noproxy '*' "$url/api/health" 2>/dev/null |
        "$node_binary" -e 'try { const data = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exitCode = data.app === "roundtable" ? 0 : 1; } catch { process.exitCode = 1; }'
}
if ! healthy; then
    backend=''
    if command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
        unit="roundtable-backend-$port"
        if ! systemctl --user is-active --quiet "$unit"; then
            systemd-run --user --quiet --collect --unit="$unit" --working-directory="$root" \
                --property=Type=exec --property="StandardOutput=append:$state/backend.log" \
                --property=StandardError=inherit --setenv="PORT=$port" --setenv="PATH=$PATH" \
                "$node_binary" "$root/server.mjs" 9>&- || show_error "Backend konnte nicht starten. Log: $state/backend.log"
        fi
    else
        PORT="$port" nohup "$node_binary" "$root/server.mjs" </dev/null >>"$state/backend.log" 2>&1 9>&- &
        backend=$!
    fi
    for attempt in {1..40}; do
        if healthy; then break; fi
        if [[ -n "$backend" ]] && ! kill -0 "$backend" 2>/dev/null; then break; fi
        sleep 0.2
    done
    healthy || show_error "Backend antwortet nicht. Log: $state/backend.log"
fi

flock -u 9
exec 9>&-
for candidate in brave-browser google-chrome chromium chromium-browser microsoft-edge; do
    if command -v "$candidate" >/dev/null 2>&1; then
        exec "$candidate" --app="$url" --user-data-dir="$state/browser" --no-first-run --no-default-browser-check
    fi
done
exec xdg-open "$url"
