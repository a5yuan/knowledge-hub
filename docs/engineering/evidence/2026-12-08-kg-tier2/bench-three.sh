#!/usr/bin/env bash
# 三态对比：A=原始 / B=仅关标签 / C=关标签+关箭头与动画
# 每个状态：换源码 → 构建 → 重启预览 → 用同一份测量脚本（强制 GC、6 次取最小）
set -u
ROOT="D:/桌面/AI项目/企业级知识库"
FRONT="$ROOT/knowledge-hub-front"

run_state () {
  local sha="$1" tag="$2"
  echo "════════ $tag ($sha) ════════"
  cd "$ROOT" || exit 1
  git checkout "$sha" -- knowledge-hub-front/src/components/charts/GraphCanvas.vue knowledge-hub-front/src/views/knowledge-graph/Index.vue
  cd "$FRONT" || exit 1
  pnpm build > /tmp/build-$tag.log 2>&1 || { echo "BUILD FAIL"; tail -5 /tmp/build-$tag.log; return 1; }
  PID=$(netstat -ano | grep ":4173 .*LISTENING" | head -1 | awk '{print $5}')
  [ -n "$PID" ] && taskkill //PID "$PID" //F > /dev/null 2>&1
  sleep 2
  nohup npx vite preview --port 4173 > /tmp/prev-$tag.log 2>&1 &
  sleep 12
  cd "$FRONT/.evidence" || exit 1
  node measure2.mjs "$tag" 2>&1 | grep -v "无法终止\|原因:"
}

run_state df4cc42 A-original
run_state bc9dde7 B-标签关闭
run_state 978a60f C-再关箭头动画

cd "$ROOT"
git checkout HEAD -- knowledge-hub-front/src/components/charts/GraphCanvas.vue knowledge-hub-front/src/views/knowledge-graph/Index.vue
echo "源码已恢复到 HEAD"
