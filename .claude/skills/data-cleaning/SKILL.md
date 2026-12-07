---
name: data-cleaning
description: Run the Data Cleaning pass of the tiktok-scraper pipeline — read every exported video of a batch and remove the ones whose content is completely off-topic to agriculture (or in a foreign language) from the exported files, before the batch is served. Use when the user says "cleaning", "data cleaning", asks to clean a batch's data, or asks to remove off-topic / noise videos before "serve data".
---

# Data Cleaning (TikTok)

Ported from the Data Cleaning half of the `phase3-5-zone-reconciliation` skill in `facebook-group-feed-scraper`. TikTok has no Phase 2.5 / 3 / 3.5 (no region tagging, no profile scrape, no `zone` column), so there is nothing to wait for first: cleaning runs directly on a batch's **finished export files**, and it is the step right **before** `serve-data`.

Phase 1's keyword search is loose enough that a video can contain the search keyword in its caption while being unrelated to farming — a cooking video, a song or dance trend, a dialect word that happens to match, giveaway/spam, a brand with the same name, etc. This step finds that noise and (with approval) removes it from the exported files so serving isn't polluted. **This step never touches the database** — it only rewrites the exported files on disk.

## 0. Confirm the batch is ready

1. Check the batch is finished: `GET /batches/:id/insights` → `timing.is_finished = true`, and no video in `results.videos.by_status` is still `pending` / `processing`. If not, tell the user and stop — don't clean a partial batch.
2. Make sure the export exists and is fresh. If `export-csv/<batch-slug>/` (or `export/<batch-slug>/`) is missing, or the batch has had new data since the last export, ask whether to (re-)run `GET /batches/:id/export/csv` (or `/export` for Excel). Never re-export silently over files the user may already have cleaned — a re-export brings the removed videos back.
3. Ask which format the user is working in, unless obvious: `export-csv/` (pairs of `search-<id>-<slug>-videos.csv` + `-comments.csv`) or `export/` (`search-<id>-<slug>.xlsx` with sheets `videos` and `comments`). Clean whichever they will serve from; if they serve from CSV, clean the CSV.

## 1. Scope the batch

List every `<query-slug>` folder under the batch and count videos and comments per file. Sum the totals before deciding how to split the work, and note any single file that dwarfs the rest (isolate it for its own reader).

```python
import csv, glob, os
for vf in glob.glob('export-csv/<batch>/*/*-videos.csv'):
    with open(vf, newline='', encoding='utf-8') as f:
        n = sum(1 for _ in csv.DictReader(f))
```

Batch exports are already deduped per `video_id` inside one batch export; you don't need to dedup here.

## 2. The criterion — topic, not product

Flag a video only if its content has **no connection to agriculture/cultivation at all**. This is a much looser bar than "genuine product mention". Core test: read the caption (`desc`) for context — is it actually about agriculture, or something else that only coincidentally matched the keyword?

- **Keep**: farming in general, a different crop, a competitor's product, **harvest/produce sales in an agricultural context (someone selling their own harvest or seeds)** even if it never mentions the registered product, pest/fertilizer/weather talk, a reseller listing many varieties, a tutorial/review/unboxing of seeds or farm inputs.
- **Flag**: content whose context is clearly **not agriculture**:
  - **Cooking / food videos** that use the product name as an ingredient ("bara api", grilling, recipes) — a recipe isn't a cultivation/harvest topic.
  - **Foreign-language content from another country** — flag regardless of topic. This is distinct from a *local* Indonesian regional dialect, which is always fine (judge by whether the rest is genuinely agricultural). A seed variety name shared internationally can pull in real farming videos from, e.g., the Philippines or Brazil — still flag them: this project's scope is the Indonesian market only. Judge by language/country, not by whether the video happens to be agricultural.
  - **TikTok-specific noise**: song/dance/meme/trend videos that only reuse a keyword as a hashtag, giveaways and "follow for follow" spam, hashtag-stuffed captions with no real content, pranks/skits, an influencer or unrelated brand with the same name.
  - A place or mining-company name, an animal/fish name, gambling/scam spam, unrelated personal/social content, or a business ad with nothing to do with farming — landing in the results purely by coincidence.

TikTok captions are short and hashtag-heavy, so also use `author_name`, the hashtags in `desc`, and the video's comment thread **as context** when a caption is terse. Don't flag a video just because most of it is off-topic if it also contains a genuine first-person farming account ("dari kebun saya" + then a recipe idea) — that keeps it on-topic. Collect genuinely ambiguous cases (e.g. a UMKM/brand video whose name references the crop but whose content doesn't) as a separate **borderline, needs a decision** list rather than silently deciding either way.

## 3. Scale with parallel agents

There's no regex pre-filter: **every video** in every file has to be read, since the thing being judged is the whole video's topic. Isolate any file whose video count dwarfs the rest into its own agent; group the remaining files by crop/product family. Give each agent its own scratch-file prefix and have it walk the list sequentially start to finish (in chunks) — don't trust "no off-topic hits" from a keyword pre-scan alone, since an off-topic video won't always contain an obvious red-flag word. Only spawn agents when the user has asked for them or the batch is too large to read inline; otherwise read in chunks yourself.

## 4. Output schema — videos only, never comment-level rows

```
source_file, video_id, author_name, text_snippet, reason_off_topic
```

- `reason_off_topic` (and the borderline list's `note`): write in **Indonesian** — the user reviews these reports in Indonesian.
- **Standing rule (carried over from the Facebook pipeline, no exceptions): this step judges and reports on VIDEOS ONLY.** The call is made solely on the video's own caption/metadata. No `row_type` column and no comment-level rows in the report, ever — don't scan comments to produce standalone flags, not even "for information." If the video itself is about agriculture, every comment under it stays, regardless of what it says (spam, foreign language, unrelated). Reading a video's comments for *context* when the caption is ambiguous is the only reason to look at them here.
- One combined report per batch with a count of videos read vs. flagged per file, plus a separate list of borderline **videos** that weren't auto-decided.
- **Deletion policy:** every row in the report is a video to delete (the video + its full comment thread cascades with it). If a video isn't flagged, it and all its comments are left alone.

## 5. Review with the user before deleting anything

Send the combined report (and the borderline list) and wait for explicit approval — this is a destructive edit to the batch's exported files. Call out anything systematic noticed in passing (e.g. one comment thread that looks like a scraper comment↔video mismatch, or a recurring spam pattern across many files) as its own item — judgment calls for the user, not something to silently fold into or leave out of the deletion list.

## 6. Delete — files only, never the database

1. Split the approved report into `video_ids_to_delete` per file.
2. Back up first: copy the batch folder to a sibling (e.g. `export-csv/<batch>.before-cleaning/`) unless the user says not to, so the step is reversible. Tell the user where the backup is.
3. For each affected file pair: read the videos and comments fully, drop videos whose `video_id` is in that file's delete set, **and cascade** — drop every comment whose `video_id` points at a deleted video.
4. CSV: rewrite with the **same header, same column order, UTF-8 (no BOM) and `\r\n` line endings** as the original (that's what `csvExport.ts` writes), using the `csv` module so quoting stays RFC4180. Excel: build a fresh workbook with the filtered rows and the same two sheets (`videos`, `comments`), then overwrite the original. Never delete rows in place.
5. Before writing for real, do a **dry-run count pass** (no file writes) and confirm the expected totals match what the filter will actually remove.
6. After writing, reopen each rewritten file and confirm it still parses and the video/comment counts dropped by exactly the expected amount.
7. Report a per-file before/after table (videos removed, comments removed via cascade) and the batch totals. Delete any scratch script when done.

If the user also wants the database's own records cleaned to match, that is a separate, explicit request — not implied by this one. Re-exporting the batch later will bring the removed videos back; tell the user so.

## 7. Hand-off

Once the user confirms the cleaned files, the next step is `serve-data`, which merges the cleaned per-keyword files per crop. Its source must be these cleaned files.
