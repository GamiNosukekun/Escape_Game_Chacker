import fs from 'fs';
import * as cheerio from 'cheerio';
import { GoogleGenAI, Type } from '@google/genai';
import { chromium } from 'playwright';

// ===== 設定エリア =====
const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const DISCORD_CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SENT_FILE = './sent.json';

// 監視したい公式サイトの一覧
const TARGET_SITES = [
  {
    name: 'SCRAP（リアル脱出ゲーム）',
    listUrl: 'https://realdgame.jp/event/',
    linkSelector: 'a[href*="/event/"], a[href*="/s/"]',
    useBrowser: false,
  },
  {
    name: 'タカラッシュ',
    listUrl: 'https://huntersvillage.jp/quest/',
    linkSelector: 'a[href*="/quest/"]',
    useBrowser: false,
  },
  {
    name: 'Escape.ID',
    listUrl: 'https://escape.id/',
    linkSelector: 'a[href*="/events/"], a[href*="/e/"]',
    useBrowser: true,
  },
];
// =====================

if (!DISCORD_BOT_TOKEN || !DISCORD_CHANNEL_ID || !GEMINI_API_KEY) {
  console.error(
    'エラー: 環境変数 DISCORD_BOT_TOKEN、DISCORD_CHANNEL_ID、または GEMINI_API_KEY が設定されていません。'
  );
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// AIに抽出させるJSONデータ構造（organizer を追加）
const nazotokiSchema = {
  type: Type.OBJECT,
  properties: {
    is_event_page: {
      type: Type.BOOLEAN,
      description: '具体的な謎解き公演・イベントの詳細ページかどうか（一覧ページや会社概要ならfalse）',
    },
    organizer: {
      type: Type.STRING,
      description: 'その公演の実際の主催・制作・運営している企業や団体名',
    },
    event_name: {
      type: Type.STRING,
      description: '公演のタイトル',
    },
    location: {
      type: Type.STRING,
      description: '公演が行われる場所・会場名',
    },
    period: {
      type: Type.STRING,
      description: '開催期間',
    },
    team_size_and_duration: {
      type: Type.STRING,
      description: '1チームあたりの人数と所要時間（例: 1チーム4人 / 約90分）',
    },
  },
  required: [
    'is_event_page',
    'organizer',
    'event_name',
    'location',
    'period',
    'team_size_and_duration',
  ],
};

// 送信済みURLの読み込み
function loadSentUrls() {
  if (fs.existsSync(SENT_FILE)) {
    return new Set(JSON.parse(fs.readFileSync(SENT_FILE, 'utf-8')));
  }
  return new Set();
}

// 送信済みURLの保存
function saveSentUrls(sentSet) {
  fs.writeFileSync(SENT_FILE, JSON.stringify([...sentSet], null, 2));
}

// HTML取得（通常fetch / Playwright自動切替）
async function fetchHtml(url, forceBrowser = false) {
  if (!forceBrowser) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) {
        const html = await res.text();
        const $ = cheerio.load(html);
        $('script, style').remove();
        if ($('body').text().trim().length > 200) {
          return html;
        }
      }
    } catch {
      // 失敗したらPlaywrightにフォールバック
    }
  }

  // Playwright（ヘッドレスブラウザ）で取得
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    return await page.content();
  } catch (err) {
    console.error(`ブラウザ取得エラー (${url}):`, err.message);
    return '';
  } finally {
    await browser.close();
  }
}

// 一覧ページから詳細URLのリストを抽出
async function fetchEventLinks(site) {
  const html = await fetchHtml(site.listUrl, site.useBrowser);
  if (!html) return [];

  const $ = cheerio.load(html);
  const urls = new Set();

  $(site.linkSelector).each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    try {
      const absoluteUrl = new URL(href, site.listUrl).href;
      const cleanUrl = absoluteUrl.split('#')[0];
      if (cleanUrl !== site.listUrl) {
        urls.add(cleanUrl);
      }
    } catch {
      // 無効なURLはスキップ
    }
  });

  return Array.from(urls);
}

// 詳細ページから本文テキストを抽出
function extractTextFromHtml(html) {
  const $ = cheerio.load(html);
  $('script, style, nav, footer, header, iframe, noscript').remove();
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  return text.slice(0, 10000);
}

// Gemini APIで公演情報を抽出（主催団体名も判定）
async function extractEventInfo(siteName, pageText) {
  const prompt = `
以下のWebページ本文から、謎解き公演の情報を抽出してください。
具体的な公演の詳細ページではない場合（一覧ページ、お知らせまとめ、利用規約など）は is_event_page を false にしてください。

【企業・団体名（organizer）のルール】
- ページ内に実際の主催・制作・運営している企業名や団体名（例：Escape.ID上の各制作団体など）が書かれている場合は、その名前を抽出してください。
- ページ内に明記がない場合は「${siteName}」をそのまま設定してください。

情報が記載されていないその他の項目は「不明」と記載してください。

【取得元サイト名】
${siteName}

【Webページ本文】
${pageText}
`;

  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: nazotokiSchema,
    },
  });

  return JSON.parse(response.text);
}

// Discord Bot（REST API）でメッセージを送信
async function sendToDiscord(info, eventUrl) {
  const message = [
    `企業・団体名：${info.organizer}`,
    `公演名：${info.event_name}`,
    `場所：${info.location}`,
    `期間：${info.period}`,
    `チーム人数、所要時間：${info.team_size_and_duration}`,
    `URL：${eventUrl}`,
  ].join('\n');

  const res = await fetch(
    `https://discord.com/api/v10/channels/${DISCORD_CHANNEL_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: message }),
    }
  );

  if (!res.ok) {
    const errorText = await res.text();
    console.error(`Discord送信エラー (${res.status}): ${errorText}`);
  }
}

// メイン処理
async function main() {
  const sentUrls = loadSentUrls();
  let updated = false;

  for (const site of TARGET_SITES) {
    console.log(`=== チェック開始: ${site.name} ===`);
    const eventUrls = await fetchEventLinks(site);
    console.log(`検出リンク数: ${eventUrls.length}件`);

    for (const url of eventUrls) {
      if (sentUrls.has(url)) continue;

      console.log(`解析中: ${url}`);
      const html = await fetchHtml(url, site.useBrowser);
      if (!html) continue;

      const pageText = extractTextFromHtml(html);
      if (!pageText) continue;

      try {
        const info = await extractEventInfo(site.name, pageText);

        if (info.is_event_page) {
          await sendToDiscord(info, url);
          console.log(` -> 送信完了: [${info.organizer}] ${info.event_name}`);
        } else {
          console.log(` -> スキップ（公演ページではない）`);
        }

        sentUrls.add(url);
        updated = true;
      } catch (err) {
        console.error(`解析・送信エラー (${url}):`, err.message);
      }

      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  if (updated) {
    saveSentUrls(sentUrls);
    console.log('sent.json を更新しました。');
  } else {
    console.log('新しい公演はありませんでした。');
  }
}

main();

}

main();

