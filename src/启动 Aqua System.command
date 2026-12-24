#!/bin/bash
# Double-click on macOS. Connecting to a rover always requires a separate user click.
set -eu
cd -- "$(dirname "$0")"
url=http://127.0.0.1:8000
python_bin=../.aqua-venv/bin/python
aqua_service_ready() {
    /usr/bin/curl --noproxy '*' --silent --fail --max-time 1 "$url/api/rdk" | /usr/bin/grep -q '"enabled":true'
}
if aqua_service_ready; then
    /usr/bin/open "$url/"
    exit 0
fi
if [[ ! -x "$python_bin" ]]; then
    printf '%s\n' '找不到项目虚拟环境。请按 ../docs/ROVER.md 准备 .aqua-venv。'
    exit 1
fi
auth=../.aqua-venv/bin/aqua-rdk-auth
if [[ ! -x "$auth" || rdk_auth.swift -nt "$auth" ]]; then
    if /usr/bin/xcode-select -p >/dev/null 2>&1 && /usr/bin/swiftc -O rdk_auth.swift -o "$auth.new"; then
        /bin/mv -f "$auth.new" "$auth"
    else
        printf '%s\n' '未能构建钥匙串助手。没有可用助手时，密码仅用于本次连接。'
    fi
fi
printf '%s\n' 'Aqua System · 请保留此窗口。停止平台时按 Control+C。'
(
    for attempt in {1..40}; do
        if aqua_service_ready; then
            /usr/bin/open "$url/"
            exit 0
        fi
        sleep 0.25
    done
) &
exec "$python_bin" -B server.py --rdk-port 18765
