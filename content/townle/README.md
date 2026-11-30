# Townle content

Staff load these files into the bot with `/admin game: Townle` → **Import content**.
The bot checks every puzzle and reports any problem with the puzzle's ID. Valid
puzzles are added, and puzzles that haven't run yet are updated. Puzzles that
already ran are never changed or reused.

## puzzles/*.json

Each file is a list of puzzles. Any file name works.

```json
{
  "id": "phr-0001",
  "category": "phrase",
  "answer": "Piece of cake",
  "aliases": ["a piece of cake"],
  "clues": ["🍰", "😌", "✅", "🔪", "🎂", "🍽️"],
  "credit_user_id": null,
  "status": "ready"
}
```

- **category:** `character`, `phrase`, `place_object`, `everyday`, `episode` or `latest`.
- **clues:** exactly 6, hardest first. Each clue is 1 to 3 Unicode emoji. Custom server emoji aren't allowed.
- **answer:** must also be in that category's dictionary.
- **aliases:** other accepted answers. Capitals, accents, punctuation and a leading "the", "a" or "an" never matter.
- **credit_user_id:** the Discord user ID of a fan who made the puzzle. Fan puzzles run on the fan day, Saturday by default, and the daily summary credits them.
- **status:** `ready`. Puzzles marked `pending_review` or `rejected` are skipped.

## dictionaries/<category>.json

These are the possible answers for a category, shown as suggestions in `/townle guess`.
Each one needs at least 40 entries so that guessing from the list isn't too easy.
Every puzzle answer must be in its category's dictionary. Importing a dictionary
file replaces that category's list.

The team still needs to write `character.json`, `place_object.json`,
`episode.json` and `latest.json`, plus puzzles for those categories. Until then,
those days use the fallback categories (phrase, then everyday) and staff get an alert.

## blocklist.json

Emoji, and pairs of emoji, that a puzzle may not use, to keep the game
family-friendly. Add to it and import again.

## Uploading instead

**Import content** also accepts a single `.json` file:
`{ "puzzles": [...], "dictionaries": { "phrase": [...] }, "blocklist": { "emoji": [...], "pairs": [[..., ...]] } }`
