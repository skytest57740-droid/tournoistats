const fs = require("fs");
const path = require("path");
const sharp = require("sharp");
const {
  AttachmentBuilder,
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require("discord.js");

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;
const COMMAND_NAME = process.env.COMMAND_NAME || "tournoi";
const STATS_FILE = process.env.STATS_FILE || path.join(__dirname, "stats.txt");
const BACKGROUND_FILE = process.env.BACKGROUND_FILE || path.join(__dirname, "stats-background.png");
const OUTPUT_DIR = process.env.OUTPUT_DIR || path.join(__dirname, "generated");

const hashRankPattern = /^#(\d+)\s*$/;
const dottedStatPattern = /^\s*(\d+)\.\s+(.+?)\s+\.{2,}\s+(.+?)\s*$/;
const teamRankingPattern = /^\s*(\d+)\s*[-.]\s*(.+?)\s*$/;
const scoreValuePattern = /^([0-9][0-9.,]*)\s*pts?\s*$/i;

if (!TOKEN) {
  throw new Error("DISCORD_TOKEN est manquant.");
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once("ready", async () => {
  console.log(`Connecte en tant que ${client.user.tag}`);
  await registerCommands();
  console.log(`Commande /${COMMAND_NAME} prete.`);
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== COMMAND_NAME) {
    return;
  }

  const pseudo = interaction.options.getString("pseudo", true).trim();
  await interaction.deferReply();

  try {
    const stats = parseStats(fs.readFileSync(STATS_FILE, "utf8").split(/\r?\n/));
    const player = stats.findPlayer(pseudo);
    if (!player) {
      await interaction.editReply(`Joueur introuvable dans les stats : \`${pseudo}\`.`);
      return;
    }

    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const imagePath = path.join(OUTPUT_DIR, `${sanitizeFileName(player.name)}.png`);
    await renderImage(stats, player, imagePath);

    await interaction.editReply({
      content: `Stats de \`${player.name}\``,
      files: [new AttachmentBuilder(imagePath)]
    });
  } catch (error) {
    console.error(error);
    await interaction.editReply(`Erreur pendant la generation : ${error.message}`);
  }
});

client.login(TOKEN);

async function registerCommands() {
  if (!CLIENT_ID) {
    console.log("CLIENT_ID absent: enregistrement slash commande ignore.");
    return;
  }

  const command = new SlashCommandBuilder()
    .setName(COMMAND_NAME)
    .setDescription("Genere l'image de stats d'un joueur du tournoi")
    .addStringOption((option) =>
      option.setName("pseudo").setDescription("Pseudo Minecraft du joueur").setRequired(true)
    )
    .toJSON();

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: [command] });
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [command] });
  }
}

function parseStats(lines) {
  const stats = new StatsData();
  let currentSection = null;

  for (let index = 0; index < lines.length; index++) {
    const line = cleanLine(lines[index]);
    if (!line || line.startsWith("[PlayerStats]")) continue;

    const header = readHeader(line);
    if (header) {
      currentSection = header;
      continue;
    }
    if (!currentSection) continue;

    if (currentSection.toUpperCase() === "CLASSEMENT TEAM") {
      const match = line.match(teamRankingPattern);
      if (match) stats.addTeamRanking(parseInt(match[1], 10), match[2].trim());
      continue;
    }

    const dotted = line.match(dottedStatPattern);
    if (dotted) {
      addGlobalStat(stats, dotted[2].trim(), currentSection, parseInt(dotted[1], 10), dotted[3].trim());
      continue;
    }

    const ranked = line.match(hashRankPattern);
    if (!ranked) continue;

    const rank = parseInt(ranked[1], 10);
    const block = [];
    index++;
    while (index < lines.length) {
      const nextLine = cleanLine(lines[index]);
      if (!nextLine || nextLine.startsWith("[PlayerStats]")) {
        index++;
        continue;
      }
      if (hashRankPattern.test(nextLine) || readHeader(nextLine)) {
        index--;
        break;
      }
      block.push(nextLine);
      index++;
    }
    addScoreStat(stats, currentSection, rank, block);
  }

  stats.sortPlayers();
  return stats;
}

function addScoreStat(stats, section, rank, block) {
  if (block.length < 3) return;

  let valueIndex = -1;
  for (let index = block.length - 1; index >= 0; index--) {
    if (scoreValuePattern.test(block[index])) {
      valueIndex = index;
      break;
    }
  }
  if (valueIndex < 0) return;

  const names = block.slice(0, valueIndex).map((value) => value.trim()).filter(Boolean);
  if (names.length < 2) return;

  const playerName = names[0];
  const teamName = names.length >= 3 && playerName.toLowerCase() === names[1].toLowerCase() ? names[2] : names[1];
  if (!isUsablePlayerName(playerName)) return;

  const rawScore = block[valueIndex];
  const player = stats.getOrCreatePlayer(playerName);
  player.setTeamIfPresent(teamName);
  player.putGameStat(new StatEntry(normalizeStatKey(section), rank, rawScore, parseNumber(rawScore.replace(/\s*pts?\s*$/i, ""))));
}

function addGlobalStat(stats, playerName, section, rank, rawValue) {
  if (!isUsablePlayerName(playerName)) return;
  const player = stats.getOrCreatePlayer(playerName);
  player.putGlobalStat(new StatEntry(normalizeStatKey(section), rank, rawValue, parseLooseStatValue(rawValue)));
}

async function renderImage(stats, player, imagePath) {
  const background = sharp(BACKGROUND_FILE);
  const metadata = await background.metadata();
  const width = metadata.width || 1920;
  const height = metadata.height || 1009;

  const overlays = [];
  overlays.push(await svgOverlay(width, height, buildSvg(stats, player, width, height)));

  const skinBuffer = await getMinecraftSkin(player.name);
  if (skinBuffer) {
    overlays.push({
      input: await sharp(skinBuffer).resize({
        width: scaleX(width, 246),
        height: scaleY(height, 460),
        fit: "contain"
      }).png().toBuffer(),
      left: scaleX(width, 100),
      top: scaleY(height, 190)
    });
  }

  await background
    .composite(overlays)
    .png()
    .toFile(imagePath);
}

function buildSvg(stats, player, width, height) {
  const sx = (value) => scaleX(width, value);
  const sy = (value) => scaleY(height, value);
  const sf = (value) => scaleFont(width, value);

  const left = { x: sx(58), y: sy(132), w: sx(330), h: sy(755) };
  const score = { x: sx(430), y: sy(122), w: sx(620), h: sy(620) };
  const perso = { x: sx(1090), y: sy(122), w: sx(770), h: sy(620) };
  const team = { x: sx(430), y: sy(760), w: sx(1430), h: sy(190) };

  const scoreRows = [
    ["OneShot", getGameValue(player, "oneshot")],
    ["Frontiers", getGameValue(player, "frontiers")],
    ["Skywars", getGameValue(player, "skywars")],
    ["CTF", getGameValue(player, "ctf")],
    ["Gravity", getGameValue(player, "gravity")],
    ["La Faille", getGameValue(player, "lafaille", "la_faille")],
    ["Parkour", getGameValue(player, "parkour")],
    ["Donjon", getGameValue(player, "donjon")],
    ["Bomberman", getGameValue(player, "bomberman")],
    ["BlastOff", getGameValue(player, "blastoff", "blast_off")]
  ];
  const statRows = [
    ["Temps de jeu", getGlobalValue(player, "temps_de_jeu")],
    ["Jumps", getGlobalValue(player, "jump_effectuer")],
    ["Cloches donjon", getGlobalValue(player, "cloche_sonnee")],
    ["Crafts Frontiers", getGlobalValue(player, "interaction_avec")],
    ["Cibles touchees", getGlobalValue(player, "nombre_de_cible")],
    ["Coffres Skywars", getGlobalValue(player, "nombre_de_coffre")],
    ["TNT Bomberman", getGlobalValue(player, "nombre_de_tnt")]
  ];
  const teamRows = [
    ["Team", emptyFallback(player.team, "Aucune")],
    ["Partenaire", emptyFallback(stats.getPartnerName(player), "Aucun")],
    ["Classement", emptyFallback(stats.getTeamRankLabel(player.team), "Non classe")]
  ];

  return `
  <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="100%" height="100%" fill="rgba(9,16,26,0.22)"/>
    ${panel(left)}${panel(score)}${panel(perso)}${panel(team)}
    ${text("Statistiques joueur", width / 2, sy(70), sf(50), "#fff2da", "middle", true)}
    ${text(escapeXml(player.name), left.x + left.w / 2, left.y + sy(590), sf(40), "#fff", "middle", false)}
    ${text(escapeXml(emptyFallback(player.team, "Aucune team")), left.x + left.w / 2, left.y + sy(646), sf(26), "#ffe5a4", "middle", false)}
    ${text(`Total : ${formatNumber(player.getTotalPoints())} pts`, left.x + left.w / 2, left.y + sy(706), sf(25), "#fff", "middle", false)}
    ${text("Meilleurs scores", score.x + score.w / 2, score.y + sf(54), sf(38), "#fff1d6", "middle", true)}
    ${grid(scoreRows, score.x + sx(34), score.y + sy(104), score.w - sx(68), score.h - sy(138), 2, width)}
    ${text("Statistiques personnelles", perso.x + perso.w / 2, perso.y + sf(54), sf(38), "#fff1d6", "middle", true)}
    ${grid(statRows, perso.x + sx(38), perso.y + sy(104), perso.w - sx(76), perso.h - sy(138), 2, width)}
    ${text("Equipe", team.x + team.w / 2, team.y + sf(54), sf(38), "#fff1d6", "middle", true)}
    ${grid(teamRows, team.x + sx(28), team.y + sy(72), team.w - sx(56), team.h - sy(98), 3, width)}
  </svg>`;
}

function panel({ x, y, w, h }) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="30" fill="rgba(12,18,30,0.50)" stroke="rgba(255,255,255,0.32)" stroke-width="2"/>
  <rect x="${x + 2}" y="${y + 2}" width="${w - 4}" height="${Math.max(1, h / 3)}" rx="28" fill="rgba(255,255,255,0.12)"/>`;
}

function grid(rows, x, y, width, height, columns, imageWidth) {
  const gapX = scaleFont(imageWidth, 24);
  const gapY = scaleFont(imageWidth, 18);
  const rowCount = Math.ceil(rows.length / columns);
  const cellWidth = (width - gapX * (columns - 1)) / columns;
  const cellHeight = Math.max(scaleFont(imageWidth, 68), (height - gapY * Math.max(0, rowCount - 1)) / rowCount);
  return rows.map(([label, value], index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    return cell(label, value, x + col * (cellWidth + gapX), y + row * (cellHeight + gapY), cellWidth, cellHeight, imageWidth);
  }).join("");
}

function cell(label, value, x, y, width, height, imageWidth) {
  const labelSize = scaleFont(imageWidth, 24);
  const valueSize = scaleFont(imageWidth, 27);
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="20" fill="rgba(255,255,255,0.60)" stroke="rgba(255,255,255,0.42)" stroke-width="1.4"/>
  ${text(escapeXml(label), x + width / 2, y + Math.max(scaleFont(imageWidth, 30), height / 3), labelSize, "#000", "middle", false)}
  ${text(escapeXml(emptyFallback(value, "000 pts")), x + width / 2, y + Math.max(scaleFont(imageWidth, 58), (height * 2) / 3 + scaleFont(imageWidth, 6)), valueSize, "#000", "middle", false)}`;
}

function text(value, x, y, size, color, anchor, italic) {
  const style = italic ? "font-style:italic;font-weight:700;" : "font-weight:700;";
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="${size}" fill="${color}" stroke="rgba(255,255,255,0.65)" stroke-width="1" paint-order="stroke" style="${style}">${value}</text>`;
}

async function svgOverlay(width, height, svg) {
  return {
    input: Buffer.from(svg),
    left: 0,
    top: 0
  };
}

async function getMinecraftSkin(pseudo) {
  try {
    const response = await fetch(`https://mc-heads.net/body/${encodeURIComponent(pseudo)}/280`);
    if (!response.ok) return null;
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
}

function readHeader(line) {
  let cleaned = line.trim();
  while (cleaned.endsWith(":") || cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1).trim();
  if (!cleaned) return null;
  const upper = cleaned.toUpperCase();
  if (upper === "FICHIER STATS") return null;
  if (upper.startsWith("CLASSEMENT TEAM")) return "CLASSEMENT TEAM";
  if (
    upper.startsWith("SCORE ") ||
    upper.startsWith("TEMPS DE JEU") ||
    upper.startsWith("JUMP EFFECTUER") ||
    upper.startsWith("CLOCHE SONNEE") ||
    upper.startsWith("INTERACTION AVEC") ||
    upper.startsWith("NOMBRE DE ")
  ) return cleaned;
  return null;
}

function getGameValue(player, ...keys) {
  const entry = findEntry(player.getGameStats(), keys);
  return entry ? entry.rawValue : "000 pts";
}

function getGlobalValue(player, ...keys) {
  const entry = findEntry(player.getGlobalStats(), keys);
  return entry ? entry.rawValue : "000 pts";
}

function findEntry(entries, keys) {
  for (const key of keys) {
    const entry = entries.find((item) => item.key === key || item.key.startsWith(key));
    if (entry) return entry;
  }
  return null;
}

function cleanLine(line) {
  return (line || "").replace(/\u00a0/g, " ").trim();
}

function isUsablePlayerName(playerName) {
  if (!playerName) return false;
  const trimmed = playerName.trim();
  return trimmed && trimmed !== "-" && !trimmed.toLowerCase().includes("definir") && !trimmed.includes("À d") && !trimmed.includes("Ã€ d");
}

function parseLooseStatValue(rawValue) {
  const value = (rawValue || "").trim().toLowerCase();
  if (/[dhms]/.test(value)) {
    let minutes = 0;
    const day = value.match(/(\d+)\s*d/);
    const hour = value.match(/(\d+)\s*h/);
    const minute = value.match(/(\d+)\s*m/);
    const second = value.match(/(\d+)\s*s/);
    if (day) minutes += parseNumber(day[1]) * 24 * 60;
    if (hour) minutes += parseNumber(hour[1]) * 60;
    if (minute) minutes += parseNumber(minute[1]);
    if (second) minutes += parseNumber(second[1]) / 60;
    return minutes;
  }
  return parseNumber(value);
}

function parseNumber(rawValue) {
  let value = String(rawValue || "").replace(/[^0-9,.-]/g, "").trim();
  if (!value) return 0;
  if (value.includes(",") && !value.includes(".")) {
    const commaIndex = value.lastIndexOf(",");
    const digitsAfterComma = value.length - commaIndex - 1;
    value = digitsAfterComma === 3 ? value.replace(/,/g, "") : value.replace(",", ".");
  } else {
    value = value.replace(/,/g, "");
  }
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

function normalizeStatKey(section) {
  return String(section || "")
    .toLowerCase()
    .replace(/^score\s+/i, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "stat";
}

function normalizeLookupKey(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function levenshteinDistance(first, second) {
  const left = first || "";
  const right = second || "";
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = Array(right.length + 1).fill(0);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    current[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const cost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      current[rightIndex] = Math.min(current[rightIndex - 1] + 1, previous[rightIndex] + 1, previous[rightIndex - 1] + cost);
    }
    for (let index = 0; index <= right.length; index++) previous[index] = current[index];
  }
  return previous[right.length];
}

function emptyFallback(value, fallback) {
  return value && String(value).trim() ? value : fallback;
}

function sanitizeFileName(value) {
  const sanitized = String(value || "player").replace(/[^a-zA-Z0-9._-]/g, "_");
  return sanitized || "player";
}

function escapeXml(value) {
  return String(value ?? "").replace(/[<>&'"]/g, (char) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "'": "&apos;",
    "\"": "&quot;"
  }[char]));
}

function scaleX(width, value) {
  return Math.max(1, Math.round(value * (width / 1920)));
}

function scaleY(height, value) {
  return Math.max(1, Math.round(value * (height / 1009)));
}

function scaleFont(width, value) {
  return Math.max(10, Math.round(value * (width / 1920)));
}

function formatNumber(number) {
  if (Math.abs(number - Math.round(number)) < 0.0001) return String(Math.round(number));
  return number.toFixed(2).replace(/0+$/g, "").replace(/\.$/, "");
}

class StatsData {
  constructor() {
    this.playersByName = new Map();
    this.players = [];
    this.teamRankings = new Map();
  }

  getOrCreatePlayer(playerName) {
    const key = playerName.toLowerCase();
    if (!this.playersByName.has(key)) {
      const player = new PlayerData(playerName);
      this.playersByName.set(key, player);
      this.players.push(player);
    }
    return this.playersByName.get(key);
  }

  findPlayer(playerName) {
    return this.playersByName.get(String(playerName || "").toLowerCase());
  }

  addTeamRanking(rank, teamName) {
    if (rank > 0 && teamName) this.teamRankings.set(normalizeLookupKey(teamName), { rank, teamName });
  }

  getPartnerName(player) {
    if (!player?.team) return "";
    const teamKey = normalizeLookupKey(player.team);
    const partner = this.players.find((other) => other !== player && normalizeLookupKey(other.team) === teamKey && other.name.toLowerCase() !== player.name.toLowerCase());
    return partner ? partner.name : "";
  }

  getTeamRankLabel(teamName) {
    const ranking = this.findTeamRanking(teamName);
    return ranking ? `#${ranking.rank}` : "";
  }

  findTeamRanking(teamName) {
    if (!teamName) return null;
    const key = normalizeLookupKey(teamName);
    if (this.teamRankings.has(key)) return this.teamRankings.get(key);
    let best = null;
    let bestDistance = Number.MAX_SAFE_INTEGER;
    for (const [rankingKey, ranking] of this.teamRankings.entries()) {
      const distance = levenshteinDistance(key, rankingKey);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = ranking;
      }
    }
    return bestDistance <= 2 ? best : null;
  }

  sortPlayers() {
    this.players.sort((a, b) => b.getTotalPoints() - a.getTotalPoints() || a.name.localeCompare(b.name));
  }
}

class PlayerData {
  constructor(name) {
    this.name = name;
    this.team = "";
    this.gameStats = new Map();
    this.globalStats = new Map();
  }

  setTeamIfPresent(team) {
    if (team && team.trim() && team.trim() !== "-") this.team = team.trim();
  }

  putGameStat(entry) {
    const current = this.gameStats.get(entry.key);
    if (!current || entry.numberValue > current.numberValue) this.gameStats.set(entry.key, entry);
  }

  putGlobalStat(entry) {
    const current = this.globalStats.get(entry.key);
    if (!current || entry.numberValue > current.numberValue) this.globalStats.set(entry.key, entry);
  }

  getGameStats() {
    return [...this.gameStats.values()];
  }

  getGlobalStats() {
    return [...this.globalStats.values()];
  }

  getTotalPoints() {
    return [...this.gameStats.values()].reduce((total, entry) => total + entry.numberValue, 0);
  }
}

class StatEntry {
  constructor(key, rank, rawValue, numberValue) {
    this.key = key;
    this.rank = rank;
    this.rawValue = rawValue;
    this.numberValue = numberValue;
  }
}
