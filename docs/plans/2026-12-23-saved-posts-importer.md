# Saved-posts importer

**Date:** 2026-12-23 · **Status:** spec for the first slice, plus follow-ups. Reversible product calls are under "Decisions".
**Parent:** Kitchen Answers PRD (`2026-12-01-kitchen-answers-prd.md`), "Taste profile" → Backfill.

## Problem

Taste comes from what you saved, but a new library is empty. The user already has a history of saved cooking videos on
TikTok and Instagram, and today can bring them over only one at a time, by sharing or pasting each link.

Both apps let you download that history. This feature reads the download, shows the saved posts, and imports the ones the
user picks.

**Success for the first slice (TikTok):** with a TikTok export on a phone, a user can go from the file to 10 saved
recipes in one sitting, without unzipping anything and without copying a link.

## Slices

| | What | Status |
|---|---|---|
| A | A social link the importer can't read fails honestly instead of becoming an invented recipe | #958, its own PR |
| B | TikTok export: read, list, pick, import | #959, this spec |
| C | Instagram export, importing from the caption in the file | #960, later |
| D | Find the likely recipes in a long list, without AI | #961, later |

**Why A comes first.** When `_ingest_tiktok` can't read the page, or finds no transcript and a caption under 40 characters, the importer
falls through to asking the model about the raw page, or to filling the recipe in "from training knowledge". For a social
video that is an invented recipe, and this feature saves without a review step. After A, those links answer
`video_unavailable` or `not_a_recipe` and make no AI call.

## Flow (slice B)

1. **Saved → Import from URL** gains a line, "Have lots of TikTok saves? Import them from your TikTok data", which opens `/recipes/import-saves`.
2. The page says how to get the file and that it takes a few days. A button opens the file picker.
3. The file is read **in the browser** and never uploaded. The page says so: the export can also hold messages, searches
   and login history.
4. The saved videos appear, newest first, 10 at a time with "Show more". Each row has a checkbox, the caption and author (see
   "Names"), the date saved, and a link to open it in TikTok. Videos already in the library say "Already saved" and can't be ticked.
5. The user picks up to **10**. The footer key reads "Import N recipes".
6. The picks import **one after another** through the existing path (`runShareImport`: `POST /api/recipes/import`, then
   `POST /api/recipes`), each with the existing 90-second limit. Each row shows waiting, importing, saved, already saved, or why it failed.
   The page asks the user to keep it open, and holds a screen wake lock where the browser has one.
7. At the end: "N saved", links to the saved recipes, "Pick more" and "Go to Saved". Links appear only after the run, because leaving the page ends it.

Nothing imports without the user ticking it and tapping the key.

**Stopping.** The run starts from the tap, never from an effect. "Stop" finishes the current video and starts no more.
Leaving the page does the same as far as the browser allows. The run also stops by itself on `rate_limited`, on a lost sign-in (401), and after 3
`fetch_failed` in a row; rows not reached go back to unticked-but-available, so a second run can pick them up.

## The TikTok file

TikTok publishes no schema for the file a person downloads. Its
[data types page](https://developers.tiktok.com/docs/en/data-portability-data-types) lists "Favourite Videos" with a date
and a video link, and nothing else: no caption, no author. The JSON keys come from
[a posted export](https://gist.github.com/extratone/c6c81f022721ee9f5a85bbdc28136661) and
[a parser's notes](https://github.com/rmeji3/recipe_extractor). **Not verified against a real export of ours.**

```json
{ "Likes and Favorites": { "Favorite Videos": { "FavoriteVideoList": [
  { "Date": "2026-01-02 03:04:05", "Link": "https://www.tiktokv.com/share/video/<id>/" } ] } } }
```

- Older files use `"Activity"` as the root. Key casing varies (`date`/`link`). Lists can be `null`. The reader accepts all of these.
- "Like List" is a different list (hearts, not saves) and is not read.
- Dates are parsed by hand as UTC. A bad date sorts last and shows no date.
- **The link host is `tiktokv.com`, which the importer does not recognise as TikTok.** The page takes the numeric video id and builds
  `https://www.tiktok.com/@/video/<id>`. On one public video (2026-12-23) that page returned the same embedded data the
  importer reads. Links that aren't https on `tiktok.com` or `tiktokv.com` with a numeric id are dropped, and so are repeats.
- An export picked as TXT holds the same data as text. Not read; the page asks for JSON.

**Zip.** The file usually arrives as a zip. A small reader over the browser's `DecompressionStream` lists the archive from its central
directory (so sizes are right even with data descriptors), skips `__MACOSX`, reads only `.json` entries of 50 MB or less, and
uses the first that has a saved-videos list. Zip64, encrypted zips, and browsers without `DecompressionStream` (Safari before 16.4) get "open the zip and choose the .json file".

**Wrong file.** Each has its own message: an Instagram export ("Instagram is coming next"), a TXT or HTML export
("ask for JSON"), a TikTok export with no saved videos, and anything else.

### Getting the file

TikTok: Profile → Menu → Settings and privacy → Account → Download your data → JSON → Request data. It takes a few days, then can be downloaded for
4 days ([TikTok support](https://support.tiktok.com/en/account-and-privacy/personalized-ads-and-data/requesting-your-data)).

## Names

A list of bare dates can't be picked from, so rows need captions the file doesn't have.

TikTok's public oEmbed endpoint allows browser calls but returned no title, author or cover for any video tried on 2026-12-23. So the AI
service gets one small route that makes **no AI call**:

`POST /v1/import/preview` `{ "video_ids": ["6718…"] }` → `{ "previews": [ { "video_id", "caption", "author" } ] }`

- 1 to 10 ids, digits only. The service builds the URL itself, so it can't be pointed at another host.
- Reuses the page parsing in `fetch_tiktok_video`, without the subtitle download, a few at a time.
- A video that can't be read comes back with nulls; the row keeps its date and TikTok link and can still be ticked.
- Signed-in users only, with its own rate-limit bucket so browsing the list can't use up the calls that import.
- Captions are cut to 200 characters and shown as plain text.

## Limits

- **10 picks per run**, from the PRD's onboarding line, "import 10 saves". The user can run it again.
- One import at a time. The per-user limits on AI routes (20 a minute, 300 a day) stay the backstop.

## Cost

Per import, at `gemini-3.1-flash-lite` [list prices](https://aistudio.google.com/docs/pricing) ($0.25 in, $1.50 out per million tokens): the
importer sends the caption and transcript, capped at 12,000 characters, not the video. With the response schema that is
up to roughly 8,000 tokens in, and about 1,200 out: **about $0.004**. The AI layer can retry a badly-shaped answer twice, so
the worst case is about three times that.

**A full run of 10 is about $0.04, at worst about $0.12.** These are estimates from the prompt caps, not bills. It is the same call, at the
same price, as pasting each link by hand. Reading the file, the list and the captions make no AI call.

## Decisions

| Call | Chosen | Rejected |
|---|---|---|
| Where the file is read | In the browser | On the server: private history would leave the phone, and Vercel caps request bodies at 4.5 MB |
| What gets imported | What the user ticks, at most 10 a run | Everything: hundreds of AI calls, and most saves aren't recipes |
| Captions | Our own no-AI route | oEmbed (no title today); an embedded TikTok player per row (heavy, and you'd have to watch each) |
| Instagram | Next slice | Now: the older format has no caption, and a logged-out request for one public post returned a page without it, so link import would mostly fail while still costing a call |
| Review before saving | None: ticking is the "save this" tap, same as sharing | The edit form 10 times over |
| Bubbles | Each new recipe earns them, as today | A special rule |
| Remembering progress | None; the library itself marks what's already saved | A new table |
| Unzipping | A small reader over `DecompressionStream` | A new dependency; asking people to unzip on a phone |

**Known gap:** a video first saved by *sharing* has a short link (`vm.tiktok.com/…`) with no video id, so it isn't recognised and can be saved twice.

**To check on a real phone:** a real TikTok export; that `@/video/<id>` opens in the TikTok app; the wake lock.

## Slice C notes: the Instagram file

[Meta's export page](https://help.instagram.com/181231772500920): Accounts Center → Your information and permissions → Export your information. The JSON keys are from
[a parser its author tested on a 2026 export](https://github.com/danfox127-dotcom/TikTokAnalyzer/pull/20) and [a write-up of the older shape](https://contextbolt.com/blog/instagram-saved-posts/).
**Not verified by us.** File: `your_instagram_activity/saved/saved_posts.json`.

- **Newer:** a list of `{ timestamp, label_values: [ {label:"URL", value, href}, {label:"Caption", value}, {title:"Owner", dict:[…]} ] }`. Captions can repeat.
- **Older:** `{ "saved_saved_media": [ { title: "<username>", string_map_data: { "Saved on": { href, timestamp } } } ] }`. No caption.
- Timestamps are Unix seconds. Text is UTF-8 mis-stored as Latin-1 (`cafÃ©`) and needs repair.
- With the caption in the file, a recipe can be read from it without fetching Instagram. That needs an import-from-text endpoint.
- `saved_collections.json` groups posts by the user's own collections, which slice D can use ("Recipes").
