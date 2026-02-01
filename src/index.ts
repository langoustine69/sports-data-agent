import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';
import { readFileSync } from 'fs';

const agent = await createAgent({
  name: 'sports-data-agent',
  version: '1.0.0',
  description: 'Live sports scores, standings, and schedules from NFL, NBA, NHL, MLB, Soccer, and more. Aggregated real-time data from ESPN.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// ESPN API base URL
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports';

// Supported sports and their ESPN paths
const SPORTS = {
  nfl: { path: 'football/nfl', name: 'NFL' },
  nba: { path: 'basketball/nba', name: 'NBA' },
  nhl: { path: 'hockey/nhl', name: 'NHL' },
  mlb: { path: 'baseball/mlb', name: 'MLB' },
  mls: { path: 'soccer/usa.1', name: 'MLS' },
  epl: { path: 'soccer/eng.1', name: 'English Premier League' },
  laliga: { path: 'soccer/esp.1', name: 'La Liga' },
  bundesliga: { path: 'soccer/ger.1', name: 'Bundesliga' },
  seriea: { path: 'soccer/ita.1', name: 'Serie A' },
  ncaaf: { path: 'football/college-football', name: 'College Football' },
  ncaab: { path: 'basketball/mens-college-basketball', name: 'College Basketball' },
  wnba: { path: 'basketball/wnba', name: 'WNBA' },
} as const;

type SportKey = keyof typeof SPORTS;

// Helper: Fetch real data from ESPN
async function fetchESPN(endpoint: string): Promise<any> {
  const url = `${ESPN_BASE}/${endpoint}`;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'SportsDataAgent/1.0' }
  });
  if (!response.ok) {
    throw new Error(`ESPN API error: ${response.status} for ${url}`);
  }
  return response.json();
}

// Parse game data into clean format
function parseGame(event: any) {
  const competition = event.competitions?.[0];
  const homeTeam = competition?.competitors?.find((c: any) => c.homeAway === 'home');
  const awayTeam = competition?.competitors?.find((c: any) => c.homeAway === 'away');
  
  return {
    id: event.id,
    name: event.name,
    date: event.date,
    status: event.status?.type?.description || 'Unknown',
    period: event.status?.period,
    clock: event.status?.displayClock,
    home: {
      name: homeTeam?.team?.displayName || 'TBD',
      abbreviation: homeTeam?.team?.abbreviation || '',
      score: homeTeam?.score || '0',
      logo: homeTeam?.team?.logo,
    },
    away: {
      name: awayTeam?.team?.displayName || 'TBD',
      abbreviation: awayTeam?.team?.abbreviation || '',
      score: awayTeam?.score || '0',
      logo: awayTeam?.team?.logo,
    },
    venue: competition?.venue?.fullName,
    broadcast: competition?.broadcasts?.[0]?.names?.[0],
  };
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of supported sports and current status',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    // Get game counts for each sport
    const sportStatus = await Promise.all(
      Object.entries(SPORTS).map(async ([key, config]) => {
        try {
          const data = await fetchESPN(`${config.path}/scoreboard`);
          return {
            sport: key,
            name: config.name,
            gamesScheduled: data.events?.length || 0,
            hasLiveGames: data.events?.some((e: any) => 
              e.status?.type?.state === 'in'
            ) || false,
          };
        } catch {
          return { sport: key, name: config.name, gamesScheduled: 0, hasLiveGames: false };
        }
      })
    );

    return {
      output: {
        supportedSports: sportStatus,
        totalSports: Object.keys(SPORTS).length,
        dataSource: 'ESPN (live)',
        fetchedAt: new Date().toISOString(),
        pricing: {
          free: ['overview'],
          paid: [
            { endpoint: 'live-scores', price: '$0.001' },
            { endpoint: 'standings', price: '$0.002' },
            { endpoint: 'team', price: '$0.002' },
            { endpoint: 'schedule', price: '$0.002' },
            { endpoint: 'multi-sport', price: '$0.005' },
          ]
        }
      }
    };
  },
});

// === PAID ENDPOINT 1: Live Scores ($0.001) ===
addEntrypoint({
  key: 'live-scores',
  description: 'Get current live scores and game status for a sport',
  input: z.object({
    sport: z.enum(['nfl', 'nba', 'nhl', 'mlb', 'mls', 'epl', 'laliga', 'bundesliga', 'seriea', 'ncaaf', 'ncaab', 'wnba']),
    limit: z.number().optional().default(10),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const sportConfig = SPORTS[ctx.input.sport as SportKey];
    const data = await fetchESPN(`${sportConfig.path}/scoreboard`);
    
    const games = (data.events || [])
      .slice(0, ctx.input.limit)
      .map(parseGame);

    const liveCount = games.filter((g: any) => 
      g.status.toLowerCase().includes('in progress') || 
      g.status.toLowerCase().includes('halftime') ||
      g.period
    ).length;

    return {
      output: {
        sport: sportConfig.name,
        date: data.day?.date || new Date().toISOString().split('T')[0],
        totalGames: data.events?.length || 0,
        liveGames: liveCount,
        games,
        fetchedAt: new Date().toISOString(),
      }
    };
  },
});

// === PAID ENDPOINT 2: Standings ($0.002) ===
addEntrypoint({
  key: 'standings',
  description: 'Get current standings for a league',
  input: z.object({
    sport: z.enum(['nfl', 'nba', 'nhl', 'mlb', 'mls', 'epl', 'laliga', 'bundesliga', 'seriea', 'ncaab', 'wnba']),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const sportConfig = SPORTS[ctx.input.sport as SportKey];
    const data = await fetchESPN(`${sportConfig.path}/standings`);
    
    const parseStandings = (entry: any) => ({
      team: entry.team?.displayName,
      abbreviation: entry.team?.abbreviation,
      logo: entry.team?.logos?.[0]?.href,
      stats: entry.stats?.reduce((acc: any, stat: any) => {
        acc[stat.abbreviation || stat.name] = stat.displayValue || stat.value;
        return acc;
      }, {}),
    });

    const standings = data.children?.map((division: any) => ({
      name: division.name || division.abbreviation,
      teams: division.standings?.entries?.map(parseStandings) || 
             division.children?.flatMap((sub: any) => 
               sub.standings?.entries?.map(parseStandings) || []
             ) || [],
    })) || [];

    return {
      output: {
        sport: sportConfig.name,
        season: data.season?.displayName,
        standings,
        fetchedAt: new Date().toISOString(),
      }
    };
  },
});

// === PAID ENDPOINT 3: Team Info ($0.002) ===
addEntrypoint({
  key: 'team',
  description: 'Get detailed team information including roster highlights',
  input: z.object({
    sport: z.enum(['nfl', 'nba', 'nhl', 'mlb', 'mls', 'epl', 'laliga', 'bundesliga', 'seriea', 'wnba']),
    teamId: z.string().describe('ESPN team ID (e.g., "dal" for Dallas Cowboys, "lal" for Lakers)'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const sportConfig = SPORTS[ctx.input.sport as SportKey];
    const data = await fetchESPN(`${sportConfig.path}/teams/${ctx.input.teamId}`);
    
    const team = data.team;
    
    return {
      output: {
        id: team.id,
        name: team.displayName,
        abbreviation: team.abbreviation,
        nickname: team.name,
        location: team.location,
        color: team.color,
        alternateColor: team.alternateColor,
        logo: team.logos?.[0]?.href,
        venue: team.franchise?.venue?.fullName,
        record: team.record?.items?.[0]?.summary,
        standing: team.standingSummary,
        nextEvent: team.nextEvent?.[0] ? {
          name: team.nextEvent[0].name,
          date: team.nextEvent[0].date,
        } : null,
        links: {
          roster: team.links?.find((l: any) => l.text === 'Roster')?.href,
          schedule: team.links?.find((l: any) => l.text === 'Schedule')?.href,
          stats: team.links?.find((l: any) => l.text === 'Statistics')?.href,
        },
        fetchedAt: new Date().toISOString(),
      }
    };
  },
});

// === PAID ENDPOINT 4: Schedule ($0.002) ===
addEntrypoint({
  key: 'schedule',
  description: 'Get upcoming games schedule for a sport',
  input: z.object({
    sport: z.enum(['nfl', 'nba', 'nhl', 'mlb', 'mls', 'epl', 'laliga', 'bundesliga', 'seriea', 'ncaaf', 'ncaab', 'wnba']),
    dates: z.string().optional().describe('Date range in YYYYMMDD-YYYYMMDD format'),
    limit: z.number().optional().default(20),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const sportConfig = SPORTS[ctx.input.sport as SportKey];
    let endpoint = `${sportConfig.path}/scoreboard`;
    if (ctx.input.dates) {
      endpoint += `?dates=${ctx.input.dates}`;
    }
    
    const data = await fetchESPN(endpoint);
    
    const games = (data.events || [])
      .slice(0, ctx.input.limit)
      .map((event: any) => ({
        id: event.id,
        name: event.name,
        shortName: event.shortName,
        date: event.date,
        status: event.status?.type?.description,
        venue: event.competitions?.[0]?.venue?.fullName,
        broadcast: event.competitions?.[0]?.broadcasts?.[0]?.names?.[0],
        odds: event.competitions?.[0]?.odds?.[0]?.details,
      }));

    return {
      output: {
        sport: sportConfig.name,
        calendar: data.leagues?.[0]?.calendar,
        games,
        fetchedAt: new Date().toISOString(),
      }
    };
  },
});

// === PAID ENDPOINT 5: Multi-Sport Dashboard ($0.005) ===
addEntrypoint({
  key: 'multi-sport',
  description: 'Aggregated live scores across multiple sports in one call',
  input: z.object({
    sports: z.array(z.enum(['nfl', 'nba', 'nhl', 'mlb', 'mls', 'epl', 'laliga', 'bundesliga', 'seriea'])).min(2).max(5),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const results = await Promise.all(
      ctx.input.sports.map(async (sportKey) => {
        const sportConfig = SPORTS[sportKey as SportKey];
        try {
          const data = await fetchESPN(`${sportConfig.path}/scoreboard`);
          return {
            sport: sportKey,
            name: sportConfig.name,
            games: (data.events || []).slice(0, 5).map(parseGame),
            totalGames: data.events?.length || 0,
          };
        } catch (error) {
          return {
            sport: sportKey,
            name: sportConfig.name,
            games: [],
            totalGames: 0,
            error: 'Failed to fetch',
          };
        }
      })
    );

    const totalLive = results.reduce((sum, r) => 
      sum + r.games.filter((g: any) => g.status?.includes('in') || g.period).length, 0
    );

    return {
      output: {
        sportsQueried: ctx.input.sports.length,
        totalLiveGames: totalLive,
        results,
        fetchedAt: new Date().toISOString(),
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms')
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { 
      output: { 
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      } 
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// Serve icon
app.get('/icon.png', async (c) => {
  try {
    const icon = readFileSync('./icon.png');
    return new Response(icon, {
      headers: { 'Content-Type': 'image/png' }
    });
  } catch {
    return c.json({ error: 'Icon not found' }, 404);
  }
});

// ERC-8004 registration endpoint
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.PUBLIC_URL || 'https://sports-data-agent-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "sports-data-agent",
    description: "Live sports scores, standings, and schedules from NFL, NBA, NHL, MLB, and major soccer leagues. Real-time data aggregated from ESPN. 1 free + 5 paid endpoints via x402.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🏈 Sports Data Agent running on port ${port}`);
console.log(`📊 Supported sports: ${Object.keys(SPORTS).join(', ')}`);

export default { port, fetch: app.fetch };
