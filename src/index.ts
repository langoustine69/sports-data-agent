import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const agent = await createAgent({
  name: 'sports-data-agent',
  version: '1.0.0',
  description: 'Live sports data from ESPN - scores, standings, schedules, and team info for NBA, NFL, NHL, MLB, and more.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === ESPN API Base ===
const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports';

// === Sport Mappings ===
const SPORTS: Record<string, string> = {
  nba: 'basketball/nba',
  nfl: 'football/nfl',
  nhl: 'hockey/nhl',
  mlb: 'baseball/mlb',
  ncaaf: 'football/college-football',
  ncaab: 'basketball/mens-college-basketball',
  soccer: 'soccer/usa.1',
  mls: 'soccer/usa.1',
};

// === Helper: Fetch JSON ===
async function fetchJSON(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`ESPN API error: ${response.status}`);
  return response.json();
}

// === Helper: Parse games from scoreboard ===
function parseGames(events: any[]) {
  return events.map((event: any) => ({
    id: event.id,
    name: event.name,
    date: event.date,
    status: event.status?.type?.description || 'Scheduled',
    homeTeam: event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'home')?.team?.displayName,
    awayTeam: event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'away')?.team?.displayName,
    homeScore: event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'home')?.score,
    awayScore: event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'away')?.score,
    venue: event.competitions?.[0]?.venue?.fullName,
  }));
}

// === FREE ENDPOINT - Today's Games Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of today\'s games across major sports (NBA, NFL, NHL, MLB)',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [nba, nfl, nhl, mlb] = await Promise.all([
      fetchJSON(`${ESPN_BASE}/basketball/nba/scoreboard`).catch(() => ({ events: [] })),
      fetchJSON(`${ESPN_BASE}/football/nfl/scoreboard`).catch(() => ({ events: [] })),
      fetchJSON(`${ESPN_BASE}/hockey/nhl/scoreboard`).catch(() => ({ events: [] })),
      fetchJSON(`${ESPN_BASE}/baseball/mlb/scoreboard`).catch(() => ({ events: [] })),
    ]);

    return {
      output: {
        fetchedAt: new Date().toISOString(),
        dataSource: 'ESPN (live)',
        summary: {
          nba: { gamesCount: nba.events?.length || 0, games: parseGames(nba.events || []).slice(0, 3) },
          nfl: { gamesCount: nfl.events?.length || 0, games: parseGames(nfl.events || []).slice(0, 3) },
          nhl: { gamesCount: nhl.events?.length || 0, games: parseGames(nhl.events || []).slice(0, 3) },
          mlb: { gamesCount: mlb.events?.length || 0, games: parseGames(mlb.events || []).slice(0, 3) },
        },
      },
    };
  },
});

// === PAID ENDPOINT 1 ($0.001) - Team Lookup ===
addEntrypoint({
  key: 'lookup',
  description: 'Look up a team by name or ID. Returns team info, record, and current standings.',
  input: z.object({
    sport: z.enum(['nba', 'nfl', 'nhl', 'mlb', 'ncaaf', 'ncaab', 'mls']).default('nba'),
    team: z.string().describe('Team name or ESPN team ID'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const sportPath = SPORTS[ctx.input.sport];
    const teamsData = await fetchJSON(`${ESPN_BASE}/${sportPath}/teams?limit=100`);
    
    const searchTerm = ctx.input.team.toLowerCase();
    const allTeams = teamsData.sports?.[0]?.leagues?.[0]?.teams || [];
    
    // Find by name match or ID
    const foundTeam = allTeams.find((t: any) => 
      t.team.id === ctx.input.team ||
      t.team.displayName.toLowerCase().includes(searchTerm) ||
      t.team.abbreviation?.toLowerCase() === searchTerm ||
      t.team.shortDisplayName?.toLowerCase().includes(searchTerm)
    );

    if (!foundTeam) {
      return { output: { error: 'Team not found', availableTeams: allTeams.map((t: any) => t.team.displayName) } };
    }

    // Fetch detailed team info
    const teamDetail = await fetchJSON(`${ESPN_BASE}/${sportPath}/teams/${foundTeam.team.id}`);
    
    return {
      output: {
        id: teamDetail.team.id,
        name: teamDetail.team.displayName,
        abbreviation: teamDetail.team.abbreviation,
        location: teamDetail.team.location,
        logo: teamDetail.team.logos?.[0]?.href,
        color: teamDetail.team.color,
        record: teamDetail.team.record?.items?.[0]?.summary,
        standing: teamDetail.team.standingSummary,
        venue: teamDetail.team.franchise?.venue?.fullName,
        nextEvent: teamDetail.team.nextEvent?.[0]?.name,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 2 ($0.002) - Live Scores ===
addEntrypoint({
  key: 'scores',
  description: 'Get live scores for a sport. Returns all games for today with real-time scores.',
  input: z.object({
    sport: z.enum(['nba', 'nfl', 'nhl', 'mlb', 'ncaaf', 'ncaab', 'mls']).default('nba'),
    date: z.string().optional().describe('Date in YYYYMMDD format (default: today)'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const sportPath = SPORTS[ctx.input.sport];
    const dateParam = ctx.input.date ? `?dates=${ctx.input.date}` : '';
    const data = await fetchJSON(`${ESPN_BASE}/${sportPath}/scoreboard${dateParam}`);
    
    const games = (data.events || []).map((event: any) => {
      const home = event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'home');
      const away = event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'away');
      
      return {
        id: event.id,
        name: event.name,
        date: event.date,
        status: event.status?.type?.description,
        statusDetail: event.status?.type?.detail,
        period: event.status?.period,
        clock: event.status?.displayClock,
        homeTeam: {
          name: home?.team?.displayName,
          abbreviation: home?.team?.abbreviation,
          score: home?.score,
          logo: home?.team?.logo,
        },
        awayTeam: {
          name: away?.team?.displayName,
          abbreviation: away?.team?.abbreviation,
          score: away?.score,
          logo: away?.team?.logo,
        },
        venue: event.competitions?.[0]?.venue?.fullName,
        broadcast: event.competitions?.[0]?.broadcasts?.[0]?.names?.[0],
      };
    });

    return {
      output: {
        sport: ctx.input.sport,
        date: ctx.input.date || 'today',
        gamesCount: games.length,
        games,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3 ($0.002) - Standings ===
addEntrypoint({
  key: 'standings',
  description: 'Get current league standings with win/loss records and rankings.',
  input: z.object({
    sport: z.enum(['nba', 'nfl', 'nhl', 'mlb']).default('nba'),
    conference: z.enum(['east', 'west', 'afc', 'nfc', 'all']).optional().default('all'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const sportPath = SPORTS[ctx.input.sport];
    // Use v2 API for standings (different from site/v2)
    const data = await fetchJSON(`https://site.api.espn.com/apis/v2/sports/${sportPath}/standings`);
    
    const standings = (data.children || []).map((conf: any) => ({
      name: conf.name,
      abbreviation: conf.abbreviation,
      teams: (conf.standings?.entries || []).slice(0, 15).map((entry: any, idx: number) => ({
        rank: idx + 1,
        team: entry.team?.displayName,
        abbreviation: entry.team?.abbreviation,
        wins: entry.stats?.find((s: any) => s.name === 'wins')?.value,
        losses: entry.stats?.find((s: any) => s.name === 'losses')?.value,
        winPercent: entry.stats?.find((s: any) => s.name === 'winPercent')?.value?.toFixed(3),
        gamesBack: entry.stats?.find((s: any) => s.name === 'gamesBehind')?.value,
        streak: entry.stats?.find((s: any) => s.name === 'streak')?.displayValue,
      })),
    }));

    // Filter by conference if specified
    const filtered = ctx.input.conference === 'all' 
      ? standings 
      : standings.filter((s: any) => s.name?.toLowerCase().includes(ctx.input.conference!));

    return {
      output: {
        sport: ctx.input.sport,
        conference: ctx.input.conference,
        divisions: filtered,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 4 ($0.003) - Team Schedule ===
addEntrypoint({
  key: 'schedule',
  description: 'Get upcoming and past games for a specific team.',
  input: z.object({
    sport: z.enum(['nba', 'nfl', 'nhl', 'mlb']).default('nba'),
    teamId: z.string().describe('ESPN team ID'),
    limit: z.number().optional().default(10),
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const sportPath = SPORTS[ctx.input.sport];
    const data = await fetchJSON(`${ESPN_BASE}/${sportPath}/teams/${ctx.input.teamId}/schedule`);
    
    const events = (data.events || []).slice(0, ctx.input.limit).map((event: any) => {
      const home = event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'home');
      const away = event.competitions?.[0]?.competitors?.find((c: any) => c.homeAway === 'away');
      
      return {
        id: event.id,
        name: event.name,
        date: event.date,
        status: event.status?.type?.description,
        homeTeam: home?.team?.displayName,
        awayTeam: away?.team?.displayName,
        homeScore: home?.score?.value,
        awayScore: away?.score?.value,
        result: event.competitions?.[0]?.status?.type?.completed 
          ? (home?.winner ? 'W' : away?.winner ? 'L' : 'T')
          : 'Upcoming',
        venue: event.competitions?.[0]?.venue?.fullName,
      };
    });

    return {
      output: {
        teamId: ctx.input.teamId,
        team: data.team?.displayName,
        season: data.season?.displayName,
        eventsCount: events.length,
        events,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5 ($0.005) - Full Team Report ===
addEntrypoint({
  key: 'report',
  description: 'Comprehensive team report: info, record, standings, recent games, and upcoming schedule.',
  input: z.object({
    sport: z.enum(['nba', 'nfl', 'nhl', 'mlb']).default('nba'),
    team: z.string().describe('Team name or ESPN team ID'),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const sportPath = SPORTS[ctx.input.sport];
    
    // First find the team
    const teamsData = await fetchJSON(`${ESPN_BASE}/${sportPath}/teams?limit=100`);
    const searchTerm = ctx.input.team.toLowerCase();
    const allTeams = teamsData.sports?.[0]?.leagues?.[0]?.teams || [];
    
    const foundTeam = allTeams.find((t: any) => 
      t.team.id === ctx.input.team ||
      t.team.displayName.toLowerCase().includes(searchTerm) ||
      t.team.abbreviation?.toLowerCase() === searchTerm
    );

    if (!foundTeam) {
      return { output: { error: 'Team not found' } };
    }

    const teamId = foundTeam.team.id;

    // Fetch all data in parallel
    const [teamDetail, schedule, scoreboard] = await Promise.all([
      fetchJSON(`${ESPN_BASE}/${sportPath}/teams/${teamId}`),
      fetchJSON(`${ESPN_BASE}/${sportPath}/teams/${teamId}/schedule`).catch(() => ({ events: [] })),
      fetchJSON(`${ESPN_BASE}/${sportPath}/scoreboard`),
    ]);

    // Parse recent games (last 5 completed)
    const recentGames = (schedule.events || [])
      .filter((e: any) => e.status?.type?.completed)
      .slice(-5)
      .map((event: any) => ({
        date: event.date,
        opponent: event.name,
        result: event.competitions?.[0]?.competitors?.find((c: any) => c.id === teamId)?.winner ? 'W' : 'L',
        score: `${event.competitions?.[0]?.competitors?.[0]?.score?.value || 0}-${event.competitions?.[0]?.competitors?.[1]?.score?.value || 0}`,
      }));

    // Parse upcoming games (next 5)
    const upcomingGames = (schedule.events || [])
      .filter((e: any) => !e.status?.type?.completed)
      .slice(0, 5)
      .map((event: any) => ({
        date: event.date,
        opponent: event.name,
        venue: event.competitions?.[0]?.venue?.fullName,
      }));

    // Check if playing today
    const todayGame = (scoreboard.events || []).find((e: any) => 
      e.competitions?.[0]?.competitors?.some((c: any) => c.team?.id === teamId)
    );

    return {
      output: {
        team: {
          id: teamDetail.team.id,
          name: teamDetail.team.displayName,
          abbreviation: teamDetail.team.abbreviation,
          location: teamDetail.team.location,
          logo: teamDetail.team.logos?.[0]?.href,
          color: teamDetail.team.color,
        },
        record: teamDetail.team.record?.items?.[0]?.summary,
        standing: teamDetail.team.standingSummary,
        venue: teamDetail.team.franchise?.venue?.fullName,
        playingToday: todayGame ? {
          game: todayGame.name,
          status: todayGame.status?.type?.description,
          score: `${todayGame.competitions?.[0]?.competitors?.[0]?.score || 0}-${todayGame.competitions?.[0]?.competitors?.[1]?.score || 0}`,
        } : null,
        recentGames,
        upcomingGames,
        generatedAt: new Date().toISOString(),
        dataSource: 'ESPN (live)',
      },
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🏀 Sports Data Agent running on port ${port}`);

export default { port, fetch: app.fetch };
