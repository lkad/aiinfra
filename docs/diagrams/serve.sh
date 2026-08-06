#!/usr/bin/env bash
#
# serve.sh — 一行命令启动静态文件服务器（零依赖）
#
# 用法：
#   ./serve.sh              # 在 docs/diagrams 启动，端口 8765
#   ./serve.sh 9000         # 指定端口
#   ./serve.sh --help       # 帮助
#
# 退出后用 Ctrl+C 关闭
#

set -e

PORT="${1:-8765}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 找 Python (优先 3.x)，找不到再回退 Node，最后回退 busybox
PYTHON=""
if command -v python3 >/dev/null 2>&1; then
    PYTHON="python3"
elif command -v python >/dev/null 2>&1 && python -c "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)" 2>/dev/null; then
    PYTHON="python"
fi

URL="http://localhost:${PORT}/interactive-crush-vs-hash.html"

print_help() {
    cat <<EOF
Usage: ./serve.sh [PORT]

零依赖启动静态文件服务器（自动检测 python3 / node / busybox）：
  ./serve.sh                # 默认端口 8765
  ./serve.sh 9000           # 指定端口 9000

环境变量：
  PORT          端口（默认 8765）
  DIR           服务目录（默认本脚本所在目录）

打开浏览器访问：
  ${URL}
EOF
}

case "${1:-}" in
    --help|-h|help)
        print_help
        exit 0
        ;;
esac

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  AI Infra Diagrams - 静态服务器"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""
echo "  目录:    ${DIR}"
echo "  端口:    ${PORT}"
echo ""

# 优先级: python3 > python > node > busybox httpd
if [ -n "$PYTHON" ]; then
    echo "  Server:  $PYTHON -m http.server"
    echo ""
    cd "$DIR"
    # --bind 0.0.0.0 让 code-server 容器内也能开，但默认 127.0.0.1 更安全
    exec $PYTHON -m http.server $PORT
fi

if command -v node >/dev/null 2>&1; then
    echo "  Server:  npx http-server"
    echo ""
    cd "$DIR"
    exec npx --yes http-server . -p $PORT -c-1 --silent
fi

# 真的什么都没有 — 最后提示
echo "  ✗ 没找到 python3 / python / node"
echo ""
echo "  请装一个再试，或直接用下方的方法查看 HTML："
echo ""
echo "    方法 1: VS Code Live Preview"
echo "      - 编辑器右上角点 'Show Live Preview'"
echo "      - 或 Ctrl+Shift+P → Simple Browser: Show"
echo ""
echo "    方法 2: 直接拖到本机浏览器"
echo "      - 容器外的浏览器: file://${DIR}/interactive-crush-vs-hash.html"
echo ""
exit 1
