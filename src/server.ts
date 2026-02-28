import express from "express";
import cors from "cors";
import { TonClient, Address, fromNano } from "@ton/ton";
import { getHttpEndpoint } from "@orbs-network/ton-access";

const app = express();
app.use(cors());
app.use(express.json());

const CONTRACT = process.env.BLOODTHRONE_ADDRESS || "";
const CHAIN = process.env.CHAIN || "testnet";
const PORT = parseInt(process.env.PORT || "3000");

// In-memory game state cache
let gameCache: any = null;
let lastFetch = 0;
const CACHE_TTL = 2000; // 2s cache

// Round history
const roundHistory: any[] = [];

// Trade feed
const tradeFeed: any[] = [];

// ── TonClient setup ───────────────────────────────────────────────────────────
async function getClient() {
    const endpoint = await getHttpEndpoint({
        network: CHAIN === "mainnet" ? "mainnet" : "testnet"
    });
    return new TonClient({ endpoint });
}

// ── Parse game state string from getter ──────────────────────────────────────
function parseState(raw: string): Record<string, string> {
    const result: Record<string, string> = {};
    for (const part of raw.split(",")) {
        const [k, v] = part.split("=");
        if (k && v !== undefined) result[k.trim()] = v.trim();
    }
    return result;
}

// ── Fetch game state from chain ───────────────────────────────────────────────
async function fetchGameState() {
    const now = Date.now();
    if (gameCache && now - lastFetch < CACHE_TTL) return gameCache;

    try {
        const client = await getClient();
        const addr = Address.parse(CONTRACT);

        // Call get_game_state getter
        const result = await client.runMethod(addr, "game_state");
        const rawState = result.stack.readString();
        const parsed = parseState(rawState);

        const price_nano = BigInt(parsed.price || "0");
        const pot_nano = BigInt(parsed.death_pot || "0");
        const clock = parseInt(parsed.clock_remaining || "0");
        const sudden = parsed.sudden_death === "true";

        gameCache = {
            round: parseInt(parsed.round || "1"),
            king: parsed.king || "",
            king_balance: parsed.king_balance || "0",
            last_buyer: parsed.last_buyer || "",
            clock_remaining: clock,
            clock_frozen: parsed.clock_frozen === "true",
            death_pot_ton: parseFloat(fromNano(pot_nano)).toFixed(2),
            death_pot_nano: pot_nano.toString(),
            oracle_vault_ton: parseFloat(fromNano(BigInt(parsed.oracle_vault || "0"))).toFixed(2),
            sudden_death: sudden,
            price_nano: price_nano.toString(),
            price_ton: (Number(price_nano) / 1e9 / 1e6).toFixed(10), // per token
            total_supply: parsed.total_supply || "0",
            clock_mode: sudden ? "SUDDEN_DEATH" : "NORMAL",
            clock_max: sudden ? 180 : 600,
            updated_at: Date.now()
        };
        lastFetch = now;
        return gameCache;
    } catch (err) {
        console.error("fetchGameState error:", err);
        return gameCache || { error: "Failed to fetch state" };
    }
}

// ── Routes ────────────────────────────────────────────────────────────────────

// Full game state
app.get("/api/state", async (req, res) => {
    const state = await fetchGameState();
    res.json(state);
});

// Wallet stats
app.get("/api/wallet/:address", async (req, res) => {
    try {
        const client = await getClient();
        const addr = Address.parse(CONTRACT);
        const walletAddr = Address.parse(req.params.address);

        const result = await client.runMethod(addr, "wallet_stats", [
            { type: "slice", cell: walletAddr.toCell() }
        ]);
        const raw = result.stack.readString();
        const parsed = parseState(raw);

        res.json({
            address: req.params.address,
            token_balance: parsed.balance || "0",
            token_balance_fmt: formatTokens(BigInt(parsed.balance || "0")),
            reign_points: parseInt(parsed.reigns || "0"),
            is_veteran: parsed.veteran === "true",
            is_shielded: parsed.shielded === "true",
            blood_debt: parsed.debt || "0",
            oracle_rounds: parseInt(parsed.oracle_rounds || "0"),
        });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

// Trade feed (populated by indexer)
app.get("/api/trades", (req, res) => {
    res.json(tradeFeed.slice(0, 50));
});

// Round history
app.get("/api/rounds", (req, res) => {
    res.json(roundHistory.slice(0, 20));
});

// Config for frontend
app.get("/api/config", (req, res) => {
    res.json({
        contract: CONTRACT,
        chain: CHAIN,
        tonconnect_manifest: `${process.env.FRONTEND_URL}/tonconnect-manifest.json`,
        sudden_death_threshold_ton: 1000,
        clock_normal: 600,
        clock_sudden_death: 180,
        death_pot_bps: 500,
        king_earn_bps: 200,
        pot_winner_pct: 80,
        executioner_bonus_pct: 160
    });
});

app.get("/health", (req, res) => {
    res.json({ status: "ok", contract: CONTRACT, chain: CHAIN });
});

// ── Indexer: poll chain events every 5s ──────────────────────────────────────
let lastLt = BigInt(0);

async function indexer() {
    if (!CONTRACT) return;
    try {
        const client = await getClient();
        const addr = Address.parse(CONTRACT);
        const txs = await client.getTransactions(addr, { limit: 20 });

        for (const tx of txs.reverse()) {
            const lt = BigInt(tx.lt);
            if (lt <= lastLt) continue;
            lastLt = lt;

            const inMsg = tx.inMessage;
            if (!inMsg || inMsg.info.type !== "internal") continue;

            const value = inMsg.info.value.coins;
            const from = inMsg.info.src?.toString() || "unknown";

            // Parse trade type from out messages count / value
            const isBuy = Number(value) > 0 && tx.outMessages.size > 0;

            if (isBuy) {
                const trade = {
                    type: "buy",
                    wallet: from,
                    wallet_short: `${from.slice(0, 6)}...${from.slice(-4)}`,
                    ton_amount: parseFloat(fromNano(value)).toFixed(3),
                    ts: Date.now(),
                    lt: lt.toString(),
                    tx_hash: tx.hash().toString("hex").slice(0, 16)
                };
                tradeFeed.unshift(trade);
                if (tradeFeed.length > 100) tradeFeed.pop();
            }
        }
    } catch (err) {
        // Silent fail — indexer is best-effort
    }
}

// ── Utils ─────────────────────────────────────────────────────────────────────
function formatTokens(n: bigint): string {
    const num = Number(n) / 1e6;
    if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
    if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
    if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
    return num.toFixed(2);
}

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`BloodThrone backend :${PORT}`);
    console.log(`Contract: ${CONTRACT}`);
    console.log(`Chain: ${CHAIN}`);

    // Start indexer poll
    setInterval(indexer, 5000);
    indexer();

    // Clear game state cache regularly
    setInterval(() => { gameCache = null; }, 3000);
});

export default app;
