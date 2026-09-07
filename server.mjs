// AIナレッジ鑑定ツール — ローカルサーバー
// ・静的ファイル（HTML/音声/画像）を配信
// ・POST /api/saihai … 発表内容をClaudeに読ませ、AI采配（どの理由が当てはまるか＋理由文）を返す
// APIキーは .env の ANTHROPIC_API_KEY を使用（公開リポジトリには載せない）

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- 最小限の .env ローダー（依存パッケージ不要） ---
(() => {
  const envPath = path.join(__dirname, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
})();

const PORT = process.env.PORT || 5173;
const MODEL = process.env.MODEL || 'claude-opus-5';

// --- AI采配の定義（HTML側と一致させる） ---
const AI_MOVES = [
  { key: 'm1', label: '部門を超えて使える汎用性がある', mult: 1.6 },
  { key: 'm2', label: '再現手順が明快で、誰でも真似できる', mult: 1.4 },
  { key: 'm3', label: '既存のやり方を根本から変えている', mult: 1.8 },
  { key: 'm4', label: 'AIならではの新しい協業のかたち', mult: 1.5 },
  { key: 'm5', label: 'リアルな試作にまで踏み込んでいる', mult: 1.4 },
];

const SYSTEM_PROMPT = `あなたは社内イベント「AI活用プロジェクトシェア会」のAI鑑定士です。
発表された「AI活用ナレッジ」の説明文を読み、下記5つの「AI采配（加点理由）」それぞれが当てはまるかを判定します。

判定する5つの理由:
- m1「部門を超えて使える汎用性がある」（×1.6）: 他部署・他職種にも展開できるか
- m2「再現手順が明快で、誰でも真似できる」（×1.4）: プロンプトや手順が具体的に示され追試できるか
- m3「既存のやり方を根本から変えている」（×1.8）: 従来のやり方を置き換える/覆すインパクトがあるか
- m4「AIならではの新しい協業のかたち」（×1.5）: 人とAIの新しい役割分担・協働が見られるか
- m5「リアルな試作にまで踏み込んでいる」（×1.4）: 机上でなく実物・試作・実運用まで踏み込んだか

判定方針（重要）:
- このイベントは登壇者を称える場です。減点はありません。当てはまるものは前向きに拾ってください。
- ただし「胡散臭さ」を避けるため、当てはまると判定する場合は必ず説明文の中の具体的な根拠に基づく理由を書くこと。
- 根拠が説明文から読み取れない理由は apply=false にすること（憶測で当てはめない）。
- reason は日本語で40文字以内、説明文の具体的な事実を引いて簡潔に。apply=false の場合も一言（例:「言及なし」）を入れる。
- summary は全体を一言で称える総評（日本語60文字以内）。

必ず report_saihai ツールを使い、5つの理由すべて（m1〜m5）を1回ずつ含めて返すこと。`;

const TOOL = {
  name: 'report_saihai',
  description: '各AI采配理由の当否と理由、総評を報告する',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      moves: {
        type: 'array',
        description: 'm1〜m5の5件すべて',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', enum: ['m1', 'm2', 'm3', 'm4', 'm5'] },
            apply: { type: 'boolean' },
            reason: { type: 'string' },
          },
          required: ['key', 'apply', 'reason'],
          additionalProperties: false,
        },
      },
      summary: { type: 'string' },
    },
    required: ['moves', 'summary'],
    additionalProperties: false,
  },
};

const client = new Anthropic(); // ANTHROPIC_API_KEY を自動で読む

async function judgeSaihai({ description, scores, pdf }) {
  const scoreLine = scores
    ? `\n\n参考（別途の5軸採点 0〜10）: 実用性=${scores.use} 意外性=${scores.novel} 手の内=${scores.open} 汎用性=${scores.trans} ひと工夫=${scores.craft}`
    : '';
  // ユーザーコンテンツ：PDFがあれば document ブロックを先頭に、続けてテキスト指示
  const content = [];
  if (pdf && pdf.base64) {
    content.push({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: pdf.base64 },
    });
  }
  const textLead = pdf && pdf.base64
    ? `添付のPDF（発表資料）を読んで、AI采配を判定してください。`
    : `【発表内容（AI活用ナレッジ）】\n${description || ''}`;
  const note = description && pdf && pdf.base64 ? `\n\n【補足メモ】\n${description}` : '';
  content.push({ type: 'text', text: `${textLead}${note}${scoreLine}` });

  const resp = await client.messages.create({
    model: MODEL,
    max_tokens: 1500,
    output_config: { effort: 'low' },
    system: SYSTEM_PROMPT,
    tools: [TOOL],
    tool_choice: { type: 'tool', name: 'report_saihai' },
    messages: [{ role: 'user', content }],
  });
  const block = resp.content.find((b) => b.type === 'tool_use');
  if (!block) throw new Error('tool_use が返りませんでした');
  return block.input; // { moves:[...], summary }
}

// --- 静的ファイル配信 ---
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.m4a': 'audio/mp4',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.md': 'text/markdown; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 40e6) req.destroy(); }); // PDF(base64)を許容
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // API: AI采配判定
    if (req.method === 'POST' && req.url === '/api/saihai') {
      if (!process.env.ANTHROPIC_API_KEY) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'ANTHROPIC_API_KEY が未設定です。.env を作成してください。' }));
        return;
      }
      const body = await readBody(req);
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch { /* noop */ }
      const description = (payload.description || '').toString().slice(0, 8000);
      const pdf = payload.pdf && payload.pdf.base64 ? payload.pdf : null;
      if (!description.trim() && !pdf) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'PDFを添付するか、説明文を入力してください。' }));
        return;
      }
      const result = await judgeSaihai({ description, scores: payload.scores, pdf });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    // 静的ファイル
    let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    if (urlPath === '/') urlPath = '/kantei-simulator.html';
    const filePath = path.normalize(path.join(__dirname, urlPath));
    if (!filePath.startsWith(__dirname)) { // パストラバーサル防止
      res.writeHead(403); res.end('Forbidden'); return;
    }
    try {
      const data = await readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found: ' + urlPath);
    }
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: String(err && err.message || err) }));
  }
});

server.listen(PORT, () => {
  console.log(`\n  AIナレッジ鑑定ツール 起動`);
  console.log(`  → ブラウザで  http://localhost:${PORT}  を開いてください`);
  console.log(`  モデル: ${MODEL}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log(`  ⚠ ANTHROPIC_API_KEY が未設定です。AI采配を使うには .env を作成してください（.env.example 参照）。`);
  }
  console.log('');
});
