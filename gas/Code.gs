/**
 * AIナレッジ鑑定 — GASバックエンド
 * 役割: Google Drive フォルダ内のPDFを一覧し、選ばれたPDFを Claude に読ませて
 *       「5軸スコア＋AI采配＋総評」を返す。CORS回避のため GET + JSONP のみ。
 *
 * ▼ デプロイ手順
 *  1) https://script.google.com で新規プロジェクト作成、このファイルの内容を貼り付け
 *  2) プロジェクトの設定 → スクリプト プロパティ に以下を登録:
 *       ANTHROPIC_API_KEY : Claude の APIキー（必須）
 *       DRIVE_FOLDER_ID   : 発表PDFを入れる Drive フォルダのID（必須。フォルダURLの /folders/ の後ろ）
 *       SHARED_TOKEN      : 任意の合言葉（設定推奨。設定するとリクエストに同じ token が必要）
 *       MODEL             : 任意（既定 claude-opus-5）
 *  3) デプロイ → 新しいデプロイ → 種類「ウェブアプリ」
 *       実行するユーザー: 自分 / アクセスできるユーザー: 全員
 *  4) 発行された /exec URL を鑑定ツールの「接続設定」に貼る
 *  ※ Drive/外部通信の初回は承認ダイアログが出るので許可する
 */

function doGet(e) {
  var cb = e && e.parameter && e.parameter.callback;
  var out;
  try {
    out = handle((e && e.parameter) || {});
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  var json = JSON.stringify(out);
  if (cb) {
    return ContentService.createTextOutput(cb + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function handle(p) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('SHARED_TOKEN');
  if (token && p.token !== token) return { ok: false, error: '認証エラー（token不一致）' };

  var action = p.action || 'list';
  if (action === 'list') {
    return { ok: true, files: listPdfs(p.folder || props.getProperty('DRIVE_FOLDER_ID')) };
  }
  if (action === 'judge') {
    return { ok: true, result: judge(p.fileId, p.memo || '') };
  }
  return { ok: false, error: '不明なaction: ' + action };
}

function listPdfs(folderId) {
  if (!folderId) throw new Error('DRIVE_FOLDER_ID 未設定');
  var folder = DriveApp.getFolderById(folderId);
  var it = folder.getFiles();
  var files = [];
  while (it.hasNext()) {
    var f = it.next();
    var name = f.getName();
    if (f.getMimeType() === 'application/pdf' || /\.pdf$/i.test(name)) {
      files.push({ id: f.getId(), name: name });
    }
  }
  files.sort(function (a, b) { return a.name.localeCompare(b.name, 'ja'); });
  return files;
}

function judge(fileId, memo) {
  if (!fileId) throw new Error('fileId 未指定');
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('ANTHROPIC_API_KEY 未設定');
  var model = props.getProperty('MODEL') || 'claude-opus-5';

  var blob = DriveApp.getFileById(fileId).getBlob();
  var b64 = Utilities.base64Encode(blob.getBytes());

  var lead = '添付のPDF（発表資料）を読んで、5軸の採点とAI采配の判定を行ってください。'
    + (memo ? ('\n\n【補足メモ】\n' + memo) : '');

  var body = {
    model: model,
    max_tokens: 1500,
    output_config: { effort: 'low' },
    system: SYSTEM_PROMPT,
    tools: [TOOL],
    tool_choice: { type: 'tool', name: 'report_judgement' },
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
        { type: 'text', text: lead }
      ]
    }]
  };

  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode();
  var data = JSON.parse(resp.getContentText());
  if (code !== 200) {
    throw new Error('Claude APIエラー: ' + code + ' ' + ((data && data.error && data.error.message) || ''));
  }
  var block = (data.content || []).filter(function (b) { return b.type === 'tool_use'; })[0];
  if (!block) throw new Error('tool_use が返りませんでした');
  return block.input; // { scores:{...}, moves:[...], summary }
}

/* ===== プロンプト／ツール定義（server.mjs と同一内容） ===== */

var SYSTEM_PROMPT = [
  'あなたは社内イベント「AI活用プロジェクトシェア会」のAI鑑定士です。',
  '発表された「AI活用ナレッジ」（PDF資料・補足メモ）を読み、次の【1】【2】を行います。',
  '',
  '【1】5軸を各0〜10で採点（表には出さない裏の評価軸。数字が大きいほど高評価）:',
  '- use「使えるね度(実用性)」: 明日から自分の仕事に取り入れられるか。0=縁がなさそう / 10=月曜からマネしたい',
  '- novel「その手があったか度(意外性)」: 既存と違う発見があるか。0=まあ知ってた / 10=思いつかなかった',
  '- open「手の内度(公開度)」: プロンプト・手順・つまずきを具体的に晒したか。0=結果だけ / 10=手順まで全部',
  '- trans「よそでも使える度(汎用性)」: 他プロジェクト/他職種に展開できるか。0=ここ特有 / 10=全社で使えそう',
  '- craft「ひと工夫度(こだわり)」: AIの使い方に独自の工夫や試行錯誤があるか。0=素直に使った / 10=沼るほど作り込み',
  '',
  '【2】AI采配（5軸では拾えない質的価値）: 下記5つが当てはまるかを判定:',
  '- m1「部門を超えて使える汎用性がある」（×1.6）: 他部署・他職種にも展開できるか',
  '- m2「再現手順が明快で、誰でも真似できる」（×1.4）: プロンプトや手順が具体的に示され追試できるか',
  '- m3「既存のやり方を根本から変えている」（×1.8）: 従来のやり方を置き換える/覆すインパクトがあるか',
  '- m4「AIならではの新しい協業のかたち」（×1.5）: 人とAIの新しい役割分担・協働が見られるか',
  '- m5「リアルな試作にまで踏み込んでいる」（×1.4）: 机上でなく実物・試作・実運用まで踏み込んだか',
  '',
  '採点方針（重要・このイベントは登壇者を称える場です）:',
  '- 減点はありません。良い点は前向きに拾ってください。',
  '- ただし「胡散臭さ」を避けるため、資料内の具体的な事実に基づいて採点・判定すること。読み取れない点を憶測で高くしない。',
  '- AI采配は、apply=true にする場合は必ず資料内の具体的根拠を reason に書く。apply=false の場合も一言（例:「言及なし」）。',
  '- reason は日本語40文字以内、summary は登壇者を称える総評（日本語60文字以内）。',
  '',
  '必ず report_judgement ツールで、scores（5軸すべて）・moves（m1〜m5すべて）・summary を返すこと。'
].join('\n');

function scoreProp_() { return { type: 'integer', enum: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }; }

var TOOL = {
  name: 'report_judgement',
  description: '5軸スコア・AI采配の当否と理由・総評を報告する',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      scores: {
        type: 'object',
        description: '5軸それぞれ0〜10の整数',
        properties: {
          use: scoreProp_(), novel: scoreProp_(), open: scoreProp_(), trans: scoreProp_(), craft: scoreProp_()
        },
        required: ['use', 'novel', 'open', 'trans', 'craft'],
        additionalProperties: false
      },
      moves: {
        type: 'array',
        description: 'm1〜m5の5件すべて',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', enum: ['m1', 'm2', 'm3', 'm4', 'm5'] },
            apply: { type: 'boolean' },
            reason: { type: 'string' }
          },
          required: ['key', 'apply', 'reason'],
          additionalProperties: false
        }
      },
      summary: { type: 'string' }
    },
    required: ['scores', 'moves', 'summary'],
    additionalProperties: false
  }
};
