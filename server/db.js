// Pure-JS embedded database using NeDB (no native deps, works on any Node version)
const Datastore = require('@seald-io/nedb');
const path = require('path');

const dir = path.join(__dirname, 'data');
require('fs').mkdirSync(dir, { recursive: true });

function store(name) {
  return new Datastore({ filename: path.join(dir, `${name}.db`), autoload: true });
}

const users      = store('users');
const betStats   = store('bet_stats');
const matches    = store('matches');
const leaderboard = store('leaderboard');
const suspicious  = store('suspicious');
const replays     = store('replays');

// Indexes
users.ensureIndex({ fieldName: 'username', unique: true, sparse: false });
users.ensureIndex({ fieldName: 'email',    unique: true, sparse: false });
betStats.ensureIndex({ fieldName: 'user_id' });
matches.ensureIndex({ fieldName: 'id', unique: true });
leaderboard.ensureIndex({ fieldName: 'user_id', unique: true });
suspicious.ensureIndex({ fieldName: 'user_id' });
replays.ensureIndex({ fieldName: 'match_id' });

// ── Promisify helpers ────────────────────────────────────────
const p = (fn) => (...args) => new Promise((res, rej) =>
  fn(...args, (err, result) => err ? rej(err) : res(result))
);

module.exports = {
  suspicious: {
    flag: (doc) => p(suspicious.insert.bind(suspicious))(doc),
    recent: (limit=100) => new Promise((res,rej) =>
      suspicious.find({}).sort({ flagged_at:-1 }).limit(limit).exec((err,docs) => err?rej(err):res(docs))
    ),
    byUser: (userId) => new Promise((res,rej) =>
      suspicious.find({ user_id: userId }).sort({ flagged_at:-1 }).exec((err,docs) => err?rej(err):res(docs))
    ),
  },
  replays: {
    store: (doc) => p(replays.insert.bind(replays))(doc),
    list: (limit=50) => new Promise((res,rej) =>
      replays.find({}).sort({ created_at:-1 }).limit(limit).exec((err,docs) => err?rej(err):res(docs))
    ),
    findByMatch: (matchId) => p(replays.findOne.bind(replays))({ match_id: matchId }),
  },
  users: {
    create: (doc) => p(users.insert.bind(users))(doc),
    findByUsername: (username) => p(users.findOne.bind(users))({ usernameLower: username.toLowerCase() }),
    findByEmail:    (email)    => p(users.findOne.bind(users))({ emailLower: email.toLowerCase() }),
    findById:       (id)       => p(users.findOne.bind(users))({ _id: id }),
    updateBalance:  (id, bal)  => p(users.update.bind(users))({ _id: id }, { $set: { balance: bal } }, {}),
  },
  betStats: {
    get: (userId, tierAmt) => p(betStats.findOne.bind(betStats))({ user_id: userId, tier_amt: tierAmt }),
    upsert: async (userId, tierAmt, isWin, wagered, won) => {
      const existing = await p(betStats.findOne.bind(betStats))({ user_id: userId, tier_amt: tierAmt });
      if (existing) {
        return p(betStats.update.bind(betStats))(
          { user_id: userId, tier_amt: tierAmt },
          { $inc: { runs:1, wins: isWin?1:0, total_wagered: wagered, total_won: won } },
          {}
        );
      } else {
        return p(betStats.insert.bind(betStats))({
          user_id: userId, tier_amt: tierAmt,
          runs: 1, wins: isWin?1:0, total_wagered: wagered, total_won: won,
        });
      }
    },
  },
  matches: {
    create: (doc) => p(matches.insert.bind(matches))(doc),
    findById: (id) => p(matches.findOne.bind(matches))({ id }),
    update: (id, changes) => p(matches.update.bind(matches))({ id }, { $set: changes }, {}),
  },
  leaderboard: {
    upsert: async (userId, username, highScore, bestLevel, addWin) => {
      const existing = await p(leaderboard.findOne.bind(leaderboard))({ user_id: userId });
      if (existing) {
        return p(leaderboard.update.bind(leaderboard))(
          { user_id: userId },
          { $set: {
              username,
              high_score: Math.max(existing.high_score, highScore),
              best_level: Math.max(existing.best_level, bestLevel),
              updated_at: Date.now(),
            }, $inc: { total_wins: addWin ? 1 : 0 }
          }, {}
        );
      } else {
        return p(leaderboard.insert.bind(leaderboard))({
          user_id: userId, username,
          high_score: highScore, best_level: bestLevel,
          total_wins: addWin ? 1 : 0, updated_at: Date.now(),
        });
      }
    },
    top50: () => new Promise((res, rej) =>
      leaderboard.find({}).sort({ high_score: -1 }).limit(50).exec((err, docs) => err ? rej(err) : res(docs))
    ),
  },
};
