#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const skillDir = path.resolve(__dirname, '..');
const configPath = path.join(skillDir, 'config.json');
const watchlistPath = path.join(skillDir, 'watchlist.json');
const statePath = path.join(skillDir, 'state.json');
const socialDataKeyPath = path.join(process.env.HOME || '', '.hermes', 'secrets', 'socialdata_api_key');
const hermesEnvPath = path.join(process.env.HOME || '', '.hermes', '.env');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const pretty = args.has('--pretty');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}


function readEnvValue(filePath, names) {
  if (!fs.existsSync(filePath)) return '';
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();
    const index = line.indexOf('=');
    const key = line.slice(0, index).trim();
    if (!names.includes(key)) continue;
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value.trim();
  }
  return '';
}

function loadApiKey() {
  const envKey = (process.env.SOCIALDATA_API_KEY || process.env.SOCIALDATA_KEY || '').trim();
  if (envKey) return envKey;
  const envFileKey = readEnvValue(hermesEnvPath, ['SOCIALDATA_API_KEY', 'SOCIALDATA_KEY']);
  if (envFileKey) return envFileKey;
  if (fs.existsSync(socialDataKeyPath)) {
    return fs.readFileSync(socialDataKeyPath, 'utf8').trim();
  }
  return '';
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(text, entities) {
  if (!text) return '';
  let normalized = String(text);
  const urls = entities && Array.isArray(entities.urls) ? entities.urls.slice() : [];
  for (const urlObj of urls.reverse()) {
    if (urlObj && urlObj.url && urlObj.expanded_url) {
      normalized = normalized.replace(urlObj.url, urlObj.expanded_url);
    }
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

function parseTweetDate(tweet) {
  const value = tweet.tweet_created_at || tweet.created_at;
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function makeUrl(tweet, fallbackHandle) {
  const handle = tweet.user && tweet.user.screen_name ? tweet.user.screen_name : fallbackHandle;
  return `https://x.com/${handle}/status/${tweet.id_str}`;
}

function looksLikeReply(tweet, text) {
  return Boolean(
    tweet.in_reply_to_status_id_str ||
    tweet.in_reply_to_user_id_str ||
    tweet.in_reply_to_screen_name ||
    /^\s*@\w+/.test(text)
  );
}

async function socialSearch(apiKey, query, count) {
  const url = new URL(config.apiBaseUrl);
  url.searchParams.set('query', query);
  url.searchParams.set('count', String(Math.max(1, Math.min(20, count || 15))));

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'User-Agent': 'portfolio-news-monitor/1.0'
    }
  });

  if (response.status === 402) {
    throw new Error('SocialData credits exhausted');
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SocialData search failed (${response.status}): ${body.slice(0, 300)}`);
  }

  const data = await response.json();
  return Array.isArray(data.tweets) ? data.tweets : [];
}

function ensureStateShape(state) {
  if (!state || typeof state !== 'object') return { seenTweetIds: [], lastRunAt: null, lastDryRunAt: null };
  if (!Array.isArray(state.seenTweetIds)) state.seenTweetIds = [];
  if (!('lastRunAt' in state)) state.lastRunAt = null;
  if (!('lastDryRunAt' in state)) state.lastDryRunAt = null;
  return state;
}

function pushSeen(state, tweetId) {
  if (!state.seenTweetIds.includes(tweetId)) state.seenTweetIds.push(tweetId);
  if (state.seenTweetIds.length > config.stateLimit) {
    state.seenTweetIds = state.seenTweetIds.slice(-config.stateLimit);
  }
}

function getAssetKeywords(asset) {
  const categories = Array.isArray(asset.categories) ? asset.categories : [];
  const keywords = [];
  for (const category of categories) {
    const values = config.signalCategories && Array.isArray(config.signalCategories[category])
      ? config.signalCategories[category]
      : [];
    for (const value of values) {
      if (!keywords.includes(value)) keywords.push(value);
    }
  }
  return keywords;
}

function buildAccountQuery(asset, keywords) {
  const accounts = (asset.accounts || []).map((account) => `from:${account}`).join(' OR ');
  if (!accounts || !keywords.length) return null;
  const keywordTerms = keywords.map((keyword) => `"${keyword}"`).join(' OR ');
  return `(${accounts}) (${keywordTerms}) -is:retweet`;
}

function buildAliasQuery(asset, keywords) {
  const aliases = (asset.aliases || []).map((alias) => `"${alias}"`).join(' OR ');
  if (!aliases || !keywords.length) return null;
  const keywordTerms = keywords.map((keyword) => `"${keyword}"`).join(' OR ');
  return `(${aliases}) (${keywordTerms}) -is:retweet`;
}

function buildWatchlistQuery(asset) {
  const aliases = (asset.aliases || []).map((alias) => `"${alias}"`).join(' OR ');
  const accounts = (config.watchlistAccounts || []).map((account) => `from:${account}`).join(' OR ');
  if (!aliases || !accounts) return null;
  return `(${accounts}) (${aliases}) -is:retweet`;
}

function sourceKindForQuery(querySource) {
  if (querySource === 'asset-account-search') return 'account';
  if (querySource === 'watchlist-search') return 'watchlist';
  if (querySource === 'asset-alias-search') return 'broad';
  return 'broad';
}

function sourcePriority(asset, alert) {
  const handle = (alert.authorHandle || '').toLowerCase();
  const officialAccounts = (asset.accounts || []).map((item) => String(item).toLowerCase());
  const watchlistAccounts = (config.watchlistAccounts || []).map((item) => String(item).toLowerCase());

  if (officialAccounts.includes(handle)) return 0;
  if (watchlistAccounts.includes(handle)) return 1;
  if (sourceKindForQuery(alert.querySource) === 'account') return 2;
  if (sourceKindForQuery(alert.querySource) === 'watchlist') return 3;
  return 4;
}

function findMatchedKeywords(text, keywords) {
  const lower = text.toLowerCase();
  return keywords.filter((keyword) => lower.includes(keyword.toLowerCase()));
}

function buildStrongContextTerms(asset) {
  const terms = [];
  for (const alias of asset.aliases || []) {
    if (typeof alias === 'string' && alias.length >= 4) terms.push(alias.toLowerCase());
  }
  for (const account of asset.accounts || []) {
    if (typeof account === 'string' && account) {
      terms.push(`@${account.toLowerCase()}`);
      terms.push(account.toLowerCase());
    }
  }
  for (const term of asset.strongContextTerms || []) {
    if (typeof term === 'string' && term) terms.push(term.toLowerCase());
  }
  return [...new Set(terms)];
}

function hasStrongBroadContext(asset, text) {
  const lower = text.toLowerCase();
  const terms = buildStrongContextTerms(asset);
  const hasNamedContext = !terms.length || terms.some((term) => lower.includes(term));
  if (!hasNamedContext) return false;

  const shortAliasAsset = (asset.aliases || []).some((alias) => typeof alias === 'string' && alias.replace(/[^a-z0-9]/gi, '').length <= 4);
  if (!shortAliasAsset) return true;

  return /(defi|dao|token|mainnet|testnet|staking|yield|governance|listing|listed|launch|bridge|wallet|dex|l2|rollup|airdrop|incentive|protocol|onchain|blockchain|crypto|web3|solana|ethereum|layerzero|zksync|circle|hyperliquid|layer 2|validator|app|ai|data)/i.test(lower);
}

function assetIsPlaceholder(asset) {
  return !asset || !asset.name || asset.name === 'FILL_ME' || asset.id === 'fill-me-1';
}

function shouldUseBroadAliasSearch(asset) {
  if (!config.enableBroadAliasSearch) return false;
  if (asset && asset.broadAliasSearch === false) return false;
  return true;
}

function cleanText(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPromoLikeText(text) {
  const lower = cleanText(text).toLowerCase();
  if (!lower) return false;
  return /(early access|invite code|download the .*app|unlock your spot|use my invite code|join now|get access|sign up|waitlist|promo|referral|beta access|download now|first app that pays you|pays you for your data)/i.test(lower);
}

function isWhaleOrLargeMoneySignal(text) {
  const source = String(text || '');
  if (/(whale|largest holder|top holder|top staker|institutional|validator)/i.test(source)) return true;

  const moneyMatches = [...source.matchAll(/\$\s?(\d+(?:\.\d+)?)\s*(k|m|b|million|billion)?/gi)];
  for (const match of moneyMatches) {
    const value = Number(match[1]);
    const unit = String(match[2] || '').toLowerCase();
    if (!Number.isFinite(value)) continue;
    const normalized = unit === 'b' || unit === 'billion'
      ? value * 1_000_000_000
      : unit === 'm' || unit === 'million'
        ? value * 1_000_000
        : unit === 'k'
          ? value * 1_000
          : value;
    if (normalized >= 1_000_000) return true;
  }

  return false;
}

function isLowValueBroadMatch(asset, text) {
  const lower = cleanText(text).toLowerCase();
  if (!lower) return true;
  if (isPromoLikeText(lower)) return true;

  const shortAliasAsset = (asset.aliases || []).some((alias) => typeof alias === 'string' && alias.replace(/[^a-z0-9]/gi, '').length <= 4);
  if (!shortAliasAsset) return false;

  const hasProjectHandle = (asset.accounts || []).some((account) => lower.includes(`@${String(account).toLowerCase()}`));
  const hasStrongTerm = buildStrongContextTerms(asset).some((term) => lower.includes(term));
  const hasUsefulSignal = /(hack|exploit|drain|bug|outage|paused|emergency|depeg|oracle issue|unlock|vesting|token unlock|emissions|buyback|burn|proposal|vote|governance|snapshot|staking|restaking|yield|validator|listing|listed|perpetuals|mainnet|testnet|airdrop|incentive|partnership|integration)/i.test(lower);
  const isLargeSignal = isWhaleOrLargeMoneySignal(text);
  const isHypeOnlyStory = /(turned\s+\$?\d|\b\d+(?:[.,]\d+)?x\b|did\s+\d+(?:[.,]\d+)?x|made\s+\$?\d|earned\s+\$?\d|absolute legend|guy turned|bought .* and staked)/i.test(text);

  if (isLargeSignal) return false;
  if (isHypeOnlyStory && !hasProjectHandle) return true;

  return !(hasProjectHandle || (hasStrongTerm && hasUsefulSignal));
}

function firstSentence(text) {
  const cleaned = cleanText(text);
  const parts = cleaned.split(/(?<=[.!?])\s+/);
  return parts[0] || cleaned;
}

function trimSummary(text, max = 110) {
  const value = cleanText(text);
  if (value.length <= max) return value;
  return value.slice(0, max - 1).trimEnd() + '…';
}

function runSummarizeCli(input, instruction) {
  const summarizeBin = process.env.SUMMARIZE_BIN || 'summarize';
  const summarizeModel = process.env.SUMMARIZE_MODEL || process.env.DIGEST_SUMMARIZE_MODEL || 'cli/codex/gpt-5.4';

  const args = ['-', '--plain', '--no-color', '--model', summarizeModel, '--force-summary', '--length', 'short', '--timeout', '120s'];
  if (instruction) args.push('--prompt', instruction);

  return new Promise((resolve, reject) => {
    const child = execFile(
      summarizeBin,
      args,
      {
        cwd: process.cwd(),
        env: { ...process.env },
        timeout: 180000,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || stdout || error.message || '').trim() || error.message));
          return;
        }
        resolve(String(stdout || ''));
      }
    );

    child.stdin.write(input);
    child.stdin.end();
  });
}

function normalizeSummarizeOutput(raw) {
  return String(raw || '')
    .replace(/\s+via model cli\/[\w-]+\/[\w.-]+\s*$/i, '')
    .replace(/\s+Cached\s*·\s*cli\/[\w-]+\/[\w.-]+\s*$/i, '')
    .trim();
}

async function summarizeAlertsBatch(alerts) {
  if (!Array.isArray(alerts) || alerts.length === 0) return [];

  const payload = alerts.map((alert, index) => [
    `#${index + 1}`,
    `Asset: ${alert.assetName}`,
    `Keyword: ${alert.keyword}`,
    `Author: @${alert.authorHandle}`,
    `Text: ${alert.text}`,
  ].join('\n')).join('\n\n---\n\n');

  const instruction = [
    'Ты редактор weekly portfolio digest.',
    'Для каждого X/Twitter поста сделай короткую русскую строку.',
    'Верни ответ строго списком по одному пункту на строку в формате:',
    '#<номер> <asset> — <что произошло и почему это важно>',
    'Без markdown, без ссылок, без пустых строк.',
    'Убери англоязычный шум, обрывы, CTA и пересказ целиком.',
    'Если это риск или инцидент, назови риск прямо.',
  ].join('\n');

  const raw = normalizeSummarizeOutput(await runSummarizeCli(payload, instruction));
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const byIndex = new Map();

  for (const line of lines) {
    const match = line.match(/^#(\d+)\s+(.+)$/);
    if (!match) continue;
    byIndex.set(Number(match[1]) - 1, match[2].trim());
  }

  return alerts.map((alert, index) => byIndex.get(index) || '');
}

function makeRussianLead(alert) {
  const asset = alert.assetName;
  const keyword = alert.keyword;
  const text = cleanText(alert.text);
  const lower = text.toLowerCase();

  if (asset === 'IO' && lower.includes('tokenomics')) {
    return 'IO — обновили tokenomics: IDE, меньше инфляции, есть упор на сжигание и спрос';
  }
  if (asset === 'LINK' && lower.includes('ccip')) {
    return 'LINK — новые интеграции Chainlink/CCIP';
  }
  if (asset === 'LINK' && lower.includes('unlock')) {
    return 'LINK — прошёл очередной unlock и часть токенов ушла на биржу';
  }
  if (asset === 'USDC' && lower.includes('quantum-resistant')) {
    return 'USDC / Circle — roadmap по quantum-resistant mainnet для Arc';
  }
  if (asset === 'USDC' && lower.includes('compliance failures')) {
    return 'USDC / Circle — обсуждают крупные compliance failures и реакцию на эксплойты';
  }
  if (asset === 'ETH' && lower.includes('staked')) {
    return 'ETH — Ethereum Foundation нарастила стейкинг';
  }
  if (asset === 'ZK' && lower.includes('partnership')) {
    return 'ZK — партнёрство/интеграция для банковского ончейн-стека';
  }
  if (asset === 'ZRO' && lower.includes('buyback')) {
    return 'ZRO — новый buyback токена';
  }
  if (asset === 'ZRO' && lower.includes('vote')) {
    return 'ZRO — новый vote / governance-сигнал';
  }
  if (asset === 'Hyperliquid' && lower.includes('perpetual')) {
    return 'Hyperliquid — упоминание интеграции/perps-инфраструктуры';
  }
  if (asset === 'Hyperliquid' && lower.includes('exploit')) {
    return 'Hyperliquid — обсуждают риск/эксплойт-контекст вокруг экосистемы';
  }
  if (asset === 'SOL' && lower.includes('hack')) {
    return 'SOL — обсуждают security-инцидент или превентивные меры в Solana DeFi';
  }
  if (asset === 'SOL' && lower.includes('airdrop')) {
    return 'SOL — airdrop/экосистемный сигнал по Solana';
  }
  if (asset === 'SOL' && lower.includes('staking')) {
    return 'SOL — сигнал по staking/yield внутри экосистемы';
  }

  const sentence = trimSummary(firstSentence(text), 100);
  return `${asset} — ${sentence}`;
}

function summarizeAlertFallback(alert) {
  return `${makeRussianLead(alert)} (@${alert.authorHandle})`;
}

function mergeAiSummary(alert, aiLine) {
  const cleaned = cleanText(aiLine || '');
  if (!cleaned || cleaned.length < 18) return summarizeAlertFallback(alert);
  const line = cleaned.startsWith(`${alert.assetName} —`) ? cleaned : `${alert.assetName} — ${cleaned}`;
  return `${line} (@${alert.authorHandle})`;
}

function groupAlertsByAsset(alerts) {
  const grouped = new Map();
  for (const alert of alerts) {
    if (!grouped.has(alert.assetName)) grouped.set(alert.assetName, []);
    grouped.get(alert.assetName).push(alert);
  }
  return grouped;
}

function renderDigestMessage(groups, aiMap, partNumber = null, totalParts = null) {
  const title = partNumber && totalParts
    ? `Portfolio weekly news digest (${partNumber}/${totalParts}):`
    : 'Portfolio weekly news digest:';
  const lines = [title];
  for (const [assetName, items] of groups) {
    lines.push(``, `${assetName}:`);
    for (const item of items) {
      lines.push(`- ${aiMap.get(item.tweetId) || summarizeAlertFallback(item)}`);
      lines.push(`  ${item.url}`);
    }
  }
  return lines.join('\n');
}

function splitDigestGroups(grouped, aiMap) {
  const maxItemsPerMessage = Number(config.maxItemsPerMessage || 8);
  const maxMessageChars = Number(config.maxMessageChars || 3200);
  const chunks = [];
  let current = [];
  let currentItems = 0;

  function wouldOverflow(candidateGroups, candidateItems) {
    if (current.length > 0 && maxItemsPerMessage > 0 && candidateItems > maxItemsPerMessage) return true;
    if (current.length > 0 && maxMessageChars > 0 && renderDigestMessage(candidateGroups, aiMap).length > maxMessageChars) return true;
    return false;
  }

  for (const [assetName, items] of grouped) {
    const group = [assetName, items];
    const candidate = [...current, group];
    const candidateItems = currentItems + items.length;
    if (wouldOverflow(candidate, candidateItems)) {
      chunks.push(current);
      current = [group];
      currentItems = items.length;
    } else {
      current = candidate;
      currentItems = candidateItems;
    }
  }

  if (current.length) chunks.push(current);
  return chunks;
}

async function formatDigestMessages(alerts) {
  const grouped = groupAlertsByAsset(alerts);
  const orderedAlerts = [];
  for (const [, items] of grouped.entries()) {
    orderedAlerts.push(...items);
  }

  let aiLines = [];
  try {
    aiLines = await summarizeAlertsBatch(orderedAlerts);
  } catch (error) {
    if (process.env.PORTFOLIO_NEWS_DEBUG) {
      console.error('Portfolio digest batch summarize error:', error.message);
    }
  }

  const aiMap = new Map();
  for (const [index, alert] of orderedAlerts.entries()) {
    aiMap.set(alert.tweetId, mergeAiSummary(alert, aiLines[index]));
  }

  const chunks = splitDigestGroups(grouped, aiMap);
  return chunks.map((groups, index) => renderDigestMessage(
    groups,
    aiMap,
    chunks.length > 1 ? index + 1 : null,
    chunks.length > 1 ? chunks.length : null
  ));
}

function selectDigestAlerts(alerts) {
  const grouped = new Map();
  for (const alert of alerts) {
    if (!grouped.has(alert.assetId)) grouped.set(alert.assetId, []);
    grouped.get(alert.assetId).push(alert);
  }

  const selected = [];
  for (const items of grouped.values()) {
    items.sort((a, b) => {
      if ((a.priorityRank ?? 99) !== (b.priorityRank ?? 99)) {
        return (a.priorityRank ?? 99) - (b.priorityRank ?? 99);
      }
      return new Date(b.publishedAt) - new Date(a.publishedAt);
    });

    const nonBroad = items.filter((item) => item.sourceKind !== 'broad');
    const pool = nonBroad.length ? nonBroad : items;
    selected.push(...pool.slice(0, Number(config.maxMatchesPerAsset || 3)));
  }

  selected.sort((a, b) => {
    if ((a.priorityRank ?? 99) !== (b.priorityRank ?? 99)) {
      return (a.priorityRank ?? 99) - (b.priorityRank ?? 99);
    }
    return new Date(b.publishedAt) - new Date(a.publishedAt);
  });

  const maxDigestItems = Number(config.maxDigestItems || 0);
  return maxDigestItems > 0 ? selected.slice(0, maxDigestItems) : selected;
}

const config = readJson(configPath);
const watchlist = readJson(watchlistPath);

async function main() {
  const assets = Array.isArray(watchlist.assets) ? watchlist.assets.filter((asset) => !assetIsPlaceholder(asset)) : [];
  const rawState = fs.existsSync(statePath) ? readJson(statePath) : {};
  const state = ensureStateShape(rawState);
  const now = new Date();

  if (!assets.length) {
    const result = {
      ok: true,
      dryRun,
      checkedAt: now.toISOString(),
      setupRequired: true,
      messages: [],
      alerts: []
    };
    process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + '\n');
    return;
  }

  const apiKey = loadApiKey();
  if (!apiKey) {
    const result = {
      ok: true,
      dryRun,
      missingDependency: true,
      error: 'SocialData API key is not configured',
      messages: [],
      alerts: []
    };
    process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + '\n');
    return;
  }
  const sinceMs = now.getTime() - (Number(config.lookbackHours || 168) * 60 * 60 * 1000);
  const alerts = [];
  const consideredIds = new Set();

  for (const asset of assets) {
    const keywords = getAssetKeywords(asset);
    const queries = [];
    const accountQuery = buildAccountQuery(asset, keywords);
    const aliasQuery = buildAliasQuery(asset, keywords);
    const watchlistQuery = buildWatchlistQuery(asset);

    if (accountQuery) queries.push({ source: 'asset-account-search', query: accountQuery });
    if (shouldUseBroadAliasSearch(asset) && aliasQuery) queries.push({ source: 'asset-alias-search', query: aliasQuery });
    if (watchlistQuery) queries.push({ source: 'watchlist-search', query: watchlistQuery });

    const assetAlerts = [];
    for (const queryInfo of queries) {
      const tweets = await socialSearch(apiKey, queryInfo.query, config.queryCount);
      for (const tweet of tweets) {
        const tweetId = tweet.id_str || String(tweet.id || '');
        if (!tweetId || consideredIds.has(tweetId)) continue;

        const text = normalizeText(tweet.full_text || tweet.text || '', tweet.entities);
        if (!text || text.startsWith('RT @') || looksLikeReply(tweet, text)) continue;

        const publishedAt = parseTweetDate(tweet);
        if (!publishedAt || publishedAt.getTime() < sinceMs) continue;

        if (queryInfo.source !== 'asset-account-search') {
          const aliasRegex = new RegExp((asset.aliases || []).map(escapeRegex).join('|'), 'i');
          if (!aliasRegex.test(text)) continue;
        }

        if (queryInfo.source === 'asset-alias-search' && !hasStrongBroadContext(asset, text)) {
          continue;
        }

        if (queryInfo.source === 'asset-alias-search' && isLowValueBroadMatch(asset, text)) {
          continue;
        }

        const matchedKeywords = findMatchedKeywords(text, keywords);
        if (!matchedKeywords.length) continue;
        if (queryInfo.source !== 'asset-account-search' && isPromoLikeText(text)) continue;

        const authorHandle = tweet.user && tweet.user.screen_name ? tweet.user.screen_name : 'unknown';
        const alert = {
          assetId: asset.id,
          assetName: asset.name,
          tier: asset.tier || null,
          keyword: matchedKeywords[0],
          authorHandle,
          tweetId,
          url: makeUrl(tweet, authorHandle),
          publishedAt: publishedAt.toISOString(),
          text,
          alreadySeen: state.seenTweetIds.includes(tweetId),
          querySource: queryInfo.source
        };
        alert.priorityRank = sourcePriority(asset, alert);
        alert.sourceKind = sourceKindForQuery(queryInfo.source);

        consideredIds.add(tweetId);
        assetAlerts.push(alert);
      }
    }

    assetAlerts.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    alerts.push(...assetAlerts.slice(0, Number(config.maxMatchesPerAsset || 3)));
  }

  const newAlerts = alerts.filter((alert) => !alert.alreadySeen);
  const digestAlerts = selectDigestAlerts(newAlerts);

  if (!dryRun) {
    for (const alert of digestAlerts) pushSeen(state, alert.tweetId);
    state.lastRunAt = now.toISOString();
    writeJson(statePath, state);
  } else {
    state.lastDryRunAt = now.toISOString();
  }

  const result = {
    ok: true,
    dryRun,
    checkedAt: now.toISOString(),
    lookbackHours: config.lookbackHours,
    totals: {
      matched: alerts.length,
      new: newAlerts.length,
      digestSelected: digestAlerts.length
    },
    messages: digestAlerts.length ? await formatDigestMessages(digestAlerts) : [],
    alerts: dryRun ? alerts : digestAlerts
  };

  process.stdout.write(JSON.stringify(result, null, pretty ? 2 : 0) + '\n');
}

main().catch((error) => {
  const result = {
    ok: false,
    dryRun,
    error: error && error.message ? error.message : String(error)
  };
  process.stderr.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(1);
});
