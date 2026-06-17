import dotenv from 'dotenv';
import http from 'http';
import axios from 'axios';
import { WhoopMcpServer } from './mcp-server.js';
import { WhoopApiClient } from './whoop-api.js';
import { WhoopApiConfig } from './types.js';

// Load environment variables
dotenv.config();

// Validate required environment variables
const requiredEnvVars = ['WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET', 'WHOOP_REDIRECT_URI'];
const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);

if (missingVars.length > 0) {
  console.error('Missing required environment variables:', missingVars.join(', '));
  console.error('Please create a .env file based on env.example');
  process.exit(1);
}

// Create WHOOP API configuration
const savedTokens = WhoopMcpServer.loadSavedTokens();

const config: WhoopApiConfig = {
  clientId: process.env.WHOOP_CLIENT_ID!,
  clientSecret: process.env.WHOOP_CLIENT_SECRET!,
  redirectUri: process.env.WHOOP_REDIRECT_URI!,
  accessToken: savedTokens?.access_token,
};

// Create and run the MCP server
const server = new WhoopMcpServer(config, savedTokens?.refresh_token);

server.run().catch((error) => {
  console.error('Failed to start WHOOP MCP Server:', error);
  process.exit(1);
});

// ── Local HTTP API for cycling-coach.html ──────────────────
const apiClient = new WhoopApiClient(config);
if (savedTokens?.access_token && savedTokens?.refresh_token) {
  apiClient.setAccessToken(savedTokens.access_token, savedTokens.refresh_token, 3600);
}

const httpServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.url === '/api/whoop' && req.method === 'GET') {
    try {
      const [profile, recovery, sleep] = await Promise.all([
        apiClient.getUserProfile(),
        apiClient.getRecoveryCollection({ limit: 1 }),
        apiClient.getSleepCollection({ limit: 1 }),
      ]);
      const rec = (recovery.records?.[0]?.score ?? {}) as any;
      const slp = (sleep.records?.[0]?.score ?? {}) as any;
      const slpRecord = (sleep.records?.[0] ?? {}) as any;

      const durationMs = slpRecord?.score?.stage_summary?.total_in_bed_time_milli ?? null;
      const durationH = durationMs ? (durationMs / 3600000).toFixed(1) : null;

      res.writeHead(200);
      res.end(JSON.stringify({
        name: profile.first_name?.trim(),
        recovery_score: rec.recovery_score ?? null,
        hrv: rec.hrv_rmssd_milli ? Math.round(rec.hrv_rmssd_milli) : null,
        rhr: rec.resting_heart_rate ?? null,
        spo2: rec.spo2_percentage ? parseFloat(rec.spo2_percentage).toFixed(1) : null,
        sleep_efficiency: slp.sleep_efficiency_percentage ? Math.round(slp.sleep_efficiency_percentage) : null,
        sleep_duration_h: durationH,
        strain: rec.strain ?? null,
      }));
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  } else if (req.url === '/api/strava' && req.method === 'GET') {
    try {
      // Get fresh access token using refresh token (form-encoded)
      const tokenForm = new URLSearchParams();
      tokenForm.append('client_id', process.env.STRAVA_CLIENT_ID!);
      tokenForm.append('client_secret', process.env.STRAVA_CLIENT_SECRET!);
      tokenForm.append('refresh_token', process.env.STRAVA_REFRESH_TOKEN!);
      tokenForm.append('grant_type', 'refresh_token');
      const tokenRes = await axios.post('https://www.strava.com/oauth/token', tokenForm, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      const accessToken = tokenRes.data.access_token;

      // Fetch last 7 days of activities
      const since = Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000);
      const activitiesRes = await axios.get('https://www.strava.com/api/v3/athlete/activities', {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { after: since, per_page: 20 },
      });

      const activities = activitiesRes.data;
      const rides = activities.filter((a: any) => a.sport_type === 'Ride' || a.sport_type === 'VirtualRide');

      const totalKm = rides.reduce((sum: number, a: any) => sum + a.distance / 1000, 0);
      const totalElevation = rides.reduce((sum: number, a: any) => sum + a.total_elevation_gain, 0);
      const totalMovingSecs = rides.reduce((sum: number, a: any) => sum + a.moving_time, 0);

      const lastRide = rides[0] ? {
        name: rides[0].name,
        date: rides[0].start_date.split('T')[0],
        distance_km: (rides[0].distance / 1000).toFixed(1),
        moving_time_min: Math.round(rides[0].moving_time / 60),
        elevation_m: Math.round(rides[0].total_elevation_gain),
        avg_speed_kph: (rides[0].average_speed * 3.6).toFixed(1),
        avg_watts: rides[0].average_watts ?? null,
        suffer_score: rides[0].suffer_score ?? null,
      } : null;

      res.writeHead(200);
      res.end(JSON.stringify({
        rides_7d: rides.length,
        total_km_7d: parseFloat(totalKm.toFixed(1)),
        total_elevation_7d: Math.round(totalElevation),
        total_moving_time_h_7d: parseFloat((totalMovingSecs / 3600).toFixed(1)),
        last_ride: lastRide,
        all_rides: rides.map((a: any) => ({
          name: a.name,
          date: a.start_date.split('T')[0],
          distance_km: parseFloat((a.distance / 1000).toFixed(1)),
          moving_time_min: Math.round(a.moving_time / 60),
          elevation_m: Math.round(a.total_elevation_gain),
          avg_speed_kph: parseFloat((a.average_speed * 3.6).toFixed(1)),
          avg_watts: a.average_watts ?? null,
          suffer_score: a.suffer_score ?? null,
        })),
      }));
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  } else if (req.url === '/api/chat' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { messages, system } = JSON.parse(body);
        const aiRes = await axios.post(
          'https://api.anthropic.com/v1/messages',
          { model: 'claude-sonnet-4-5', max_tokens: 1024, system, messages },
          { headers: {
            'x-api-key': process.env.ANTHROPIC_API_KEY!,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          }}
        );
        res.writeHead(200);
        res.end(JSON.stringify(aiRes.data));
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.response?.data?.error?.message ?? err.message }));
      }
    });
  } else {
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  }
});

httpServer.listen(3001, '127.0.0.1', () => {
  console.error('WHOOP local API listening on http://localhost:3001');
});

// ── Telegram Bot ───────────────────────────────────────────
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID!;
const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;

// Per-user conversation history
const telegramHistory: { role: string; content: string }[] = [];

async function fetchWhoopData() {
  try {
    const [recovery, sleep] = await Promise.all([
      apiClient.getRecoveryCollection({ limit: 1 }),
      apiClient.getSleepCollection({ limit: 1 }),
    ]);
    const rec = (recovery.records?.[0]?.score ?? {}) as any;
    const slpRecord = (sleep.records?.[0] ?? {}) as any;
    const durationMs = slpRecord?.score?.stage_summary?.total_in_bed_time_milli ?? null;
    return {
      recovery_score: rec.recovery_score ?? null,
      hrv: rec.hrv_rmssd_milli ? Math.round(rec.hrv_rmssd_milli) : null,
      rhr: rec.resting_heart_rate ?? null,
      sleep_duration_h: durationMs ? (durationMs / 3600000).toFixed(1) : null,
      sleep_efficiency: slpRecord?.score?.sleep_efficiency_percentage ? Math.round(slpRecord.score.sleep_efficiency_percentage) : null,
    };
  } catch { return null; }
}

async function fetchStravaData() {
  try {
    const tokenForm = new URLSearchParams();
    tokenForm.append('client_id', process.env.STRAVA_CLIENT_ID!);
    tokenForm.append('client_secret', process.env.STRAVA_CLIENT_SECRET!);
    tokenForm.append('refresh_token', process.env.STRAVA_REFRESH_TOKEN!);
    tokenForm.append('grant_type', 'refresh_token');
    const tokenRes = await axios.post('https://www.strava.com/oauth/token', tokenForm, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const since = Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 1000);
    const activitiesRes = await axios.get('https://www.strava.com/api/v3/athlete/activities', {
      headers: { Authorization: `Bearer ${tokenRes.data.access_token}` },
      params: { after: since, per_page: 20 },
    });
    const rides = activitiesRes.data.filter((a: any) => a.sport_type === 'Ride' || a.sport_type === 'VirtualRide');
    return {
      rides_7d: rides.length,
      total_km_7d: parseFloat(rides.reduce((s: number, a: any) => s + a.distance / 1000, 0).toFixed(1)),
      last_ride: rides[0] ? {
        name: rides[0].name,
        date: rides[0].start_date.split('T')[0],
        distance_km: (rides[0].distance / 1000).toFixed(1),
        moving_time_min: Math.round(rides[0].moving_time / 60),
        avg_watts: rides[0].average_watts ?? null,
      } : null,
      all_rides: rides.map((a: any) => ({
        name: a.name, date: a.start_date.split('T')[0],
        distance_km: parseFloat((a.distance / 1000).toFixed(1)),
        moving_time_min: Math.round(a.moving_time / 60),
        elevation_m: Math.round(a.total_elevation_gain),
        avg_watts: a.average_watts ?? null,
      })),
    };
  } catch { return null; }
}

function buildTelegramSystemPrompt(whoop: any, strava: any): string {
  let prompt = `You are an expert cycling coach — evidence-based, direct, recovery-aware. You use polarized training principles (80/20), power-based zones, and TSS methodology. Give personalised, actionable advice based on real data. Be concise — this is a Telegram chat. Use plain text, no markdown.

Today's date: ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`;

  if (whoop) {
    prompt += `\n\nWHOOP data (today):\nRecovery: ${whoop.recovery_score}%\nHRV: ${whoop.hrv}ms\nRHR: ${whoop.rhr}bpm\nSleep: ${whoop.sleep_duration_h}h / ${whoop.sleep_efficiency}% efficiency`;
  }
  if (strava) {
    prompt += `\n\nStrava (last 7 days):\n${strava.rides_7d} rides, ${strava.total_km_7d}km total`;
    if (strava.last_ride) prompt += `\nLast ride: ${strava.last_ride.name} — ${strava.last_ride.distance_km}km, ${strava.last_ride.moving_time_min}min${strava.last_ride.avg_watts ? `, ${strava.last_ride.avg_watts}w avg` : ''}`;
    if (strava.all_rides?.length > 1) {
      prompt += `\nAll rides: ` + strava.all_rides.map((r: any) => `${r.date} ${r.name} ${r.distance_km}km`).join(', ');
    }
  }
  return prompt;
}

async function sendTelegram(chatId: string, text: string) {
  await axios.post(`${TELEGRAM_API}/sendMessage`, { chat_id: chatId, text });
}

async function handleTelegramMessage(chatId: string, text: string) {
  const [whoop, strava] = await Promise.all([fetchWhoopData(), fetchStravaData()]);
  const systemPrompt = buildTelegramSystemPrompt(whoop, strava);

  telegramHistory.push({ role: 'user', content: text });
  if (telegramHistory.length > 20) telegramHistory.splice(0, 2); // keep history manageable

  const aiRes = await axios.post(
    'https://api.anthropic.com/v1/messages',
    { model: 'claude-sonnet-4-5', max_tokens: 512, system: systemPrompt, messages: telegramHistory },
    { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } }
  );
  const reply = aiRes.data.content[0].text;
  telegramHistory.push({ role: 'assistant', content: reply });
  await sendTelegram(chatId, reply);
}

async function sendMorningBriefing() {
  const [whoop, strava] = await Promise.all([fetchWhoopData(), fetchStravaData()]);
  const systemPrompt = buildTelegramSystemPrompt(whoop, strava);
  const aiRes = await axios.post(
    'https://api.anthropic.com/v1/messages',
    {
      model: 'claude-sonnet-4-5', max_tokens: 400, system: systemPrompt,
      messages: [{ role: 'user', content: 'Give me my morning training briefing. Lead with recovery status, then recommend today\'s workout in 3 sentences max.' }]
    },
    { headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY!, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } }
  );
  await sendTelegram(TELEGRAM_CHAT_ID, '☀️ Morning briefing:\n\n' + aiRes.data.content[0].text);
}

// Poll Telegram for messages
let lastUpdateId = 0;
async function pollTelegram() {
  try {
    const res = await axios.get(`${TELEGRAM_API}/getUpdates`, {
      params: { offset: lastUpdateId + 1, timeout: 10 },
    });
    for (const update of res.data.result) {
      lastUpdateId = update.update_id;
      const msg = update.message;
      if (msg?.text && String(msg.chat.id) === TELEGRAM_CHAT_ID) {
        await handleTelegramMessage(String(msg.chat.id), msg.text);
      }
    }
  } catch {}
  setTimeout(pollTelegram, 2000);
}

// Morning briefing scheduler — fires at 7am local time
function scheduleMorningBriefing() {
  const now = new Date();
  const next7am = new Date(now);
  next7am.setHours(7, 0, 0, 0);
  if (next7am <= now) next7am.setDate(next7am.getDate() + 1);
  const msUntil7am = next7am.getTime() - now.getTime();
  setTimeout(() => {
    sendMorningBriefing().catch(console.error);
    setInterval(() => sendMorningBriefing().catch(console.error), 24 * 60 * 60 * 1000);
  }, msUntil7am);
  console.error(`Morning briefing scheduled in ${Math.round(msUntil7am / 60000)} minutes`);
}

if (TELEGRAM_TOKEN && TELEGRAM_CHAT_ID) {
  pollTelegram();
  scheduleMorningBriefing();
  console.error('Telegram bot started — @Bikediggerbot');
}
