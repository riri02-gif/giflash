# Giflash

A Quiplash-style party game where every answer is a GIF. Players join on their phones with a 4-letter room code, answer prompts by picking a GIF (from GIPHY, the same library Instagram and TikTok use for their GIF stickers), then vote on the funniest one.

- 3 to 8 players, 3 rounds (each round is worth more points)
- Each prompt goes to two players, and everyone else votes
- When the game ends, the room is deleted and everyone goes back to the menu, so finished games take up no storage
- About 40% of prompts are GIF prompts ("What happens next?", "Reply to this GIF"), pulled live from GIPHY's trending and meme GIFs, so they stay current. If GIPHY is down, the game uses text prompts only.
- **Ties:** if first place is tied at the end, the tied players each answer one tiebreaker prompt and everyone votes (500 points per vote). Up to 3 tiebreakers; if it's still tied after that, they share the win.
- **18+ mode:** the host can turn it on in the lobby. It mixes in R-rated prompts (about half of each round) and lets GIF search show R-rated GIFs. Everyone sees an 18+ tag.
- Rooms that get abandoned are deleted automatically after 30 minutes

## 1. Get a free GIPHY API key
1. Go to https://developers.giphy.com and sign up.
2. Click **Create an App**, choose **API**, and copy your key.

## 2. Run it on your computer
You need Node.js 18 or newer (https://nodejs.org).

```
npm install
GIPHY_API_KEY=your_key_here npm start
```
On Windows PowerShell: `$env:GIPHY_API_KEY="your_key_here"; npm start`

Open http://localhost:3000. To play with phones on the same Wi-Fi, open `http://YOUR-COMPUTER-IP:3000` on each phone.

## 3. Put it online for free (Render)
1. Upload this folder to a GitHub repository.
2. On https://render.com, click **New > Web Service** and pick that repository.
3. Build command: `npm install`. Start command: `npm start`.
4. Under **Environment**, add `GIPHY_API_KEY` with your key.
5. Deploy. Render gives you a link like `giflash.onrender.com` to share with friends.

On Render's free plan the site falls asleep when nobody's using it, so the first load can take about 30 seconds.

## GIPHY limits
A new (beta) GIPHY key allows 100 calls per hour. The game stays under that: it reuses searches for 12 hours, uses about 1 call per game for GIF prompts, and stops at 90 calls an hour. When it's out, players see older results or trending GIFs instead of an error.

Once GIPHY approves your production key, add `GIPHY_HOURLY_LIMIT` = `10000` in Render's Environment settings.

## Change things
- **Timers:** environment variables `T_ANSWER`, `T_VOTE`, `T_REVEAL`, `T_SCORES`, `T_FINAL` (seconds)
- **How many prompts are GIFs:** `IMAGE_PROMPT_SHARE` (default `0.4`; `0` for text only, `1` for all GIFs)
- **GIF prompt lines and search words:** `IMAGE_PROMPT_LINES` and `IMAGE_PROMPT_SEARCHES` near the top of `server.js`
- **GIF rating:** `GIPHY_RATING` for normal games (default `pg-13`) and `GIPHY_ADULT_RATING` for 18+ games (default `r`). Options: `g`, `pg`, `pg-13`, `r`
- **Prompts:** `prompts.js` has two lists, `clean` (every game) and `adult` (18+ mode only)
- **Rounds and player limits:** top of `server.js`

## Files
- `server.js`: game rooms, rounds, voting, scoring, and the GIPHY search proxy (keeps your key hidden)
- `public/`: the website players see (`index.html`, `style.css`, `app.js`)
- `prompts.js`: the prompt list
