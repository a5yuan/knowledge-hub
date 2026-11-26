// 验收探针：跑一轮 Agent SSE，打印关键事件与耗时（可复用）
const BASE = 'http://127.0.0.1:3000';
const question = process.argv[2] || '项目立项的预算审批流程是什么？超过 50 万需要谁审批？';

async function main() {
  const loginRes = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: '123456' }),
  });
  const { accessToken } = await loginRes.json();

  const t0 = Date.now();
  const resp = await fetch(`${BASE}/ai/sessions/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ content: question }),
  });

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let answer = '';
  let firstTokenMs = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split('\n\n');
    buf = frames.pop() ?? '';
    for (const f of frames) {
      const line = f.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      let p;
      try { p = JSON.parse(line.slice(5).trim()); } catch { continue; }
      const d = p.data ?? {};
      if (p.type === 'text-delta') {
        if (!firstTokenMs) firstTokenMs = Date.now() - t0;
        answer += d.delta ?? '';
        continue;
      }
      const brief = JSON.stringify(d);
      if (['data-status', 'data-plan', 'data-grade', 'data-retrieve', 'data-sources'].includes(p.type)) {
        console.log(`  <- ${p.type} ${brief.length > 300 ? brief.slice(0, 300) + '…' : brief}`);
      }
    }
  }

  console.log(`\n[首字] ${firstTokenMs}ms   [总耗时] ${Date.now() - t0}ms`);
  console.log('[answer]\n' + answer.slice(0, 900));
}

main().catch((e) => console.error('ERR', e));
