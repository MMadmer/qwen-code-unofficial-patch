# Qwen Code Unofficial Patch

A set of quality-of-life fixes for Qwen Code Desktop when it works with a local model served by
[Quasar](https://github.com/MMadmer/Quasar) (or Strata). The patch changes no file of Qwen Code: Qwen loads it through
the user environment variable `QWEN_DESKTOP_RUNTIME_DIR`, so it survives Qwen updates.

## What it adds

- **Speed panel** (`strata-speed.mjs`): the live generation speed, prompt reading progress and engine state in the
  Qwen window, and a button that loads or unloads the model.
- **Background compaction** (`strata-compact.mjs`, `strata-compact-agent.mjs`): the summary Qwen Code needs when a
  session approaches the end of its context window is prepared in advance, beside the running turn, while the model has
  a free slot. When Qwen asks for the compaction, the prepared summary answers at once instead of a wait of several
  minutes. After a long pause the compaction starts by itself. Anything the patch cannot match goes to the model
  unchanged, and Qwen then compacts in its usual way.
- **Summary rules** (`compact-hook.mjs`, `compact/instructions.txt`): a PreCompact hook that adds rules to the summary
  prompt, so that the summary keeps the state of the work rather than a retelling of the conversation.

Settings of the compaction are in `compact/settings.json` (thresholds as shares of Qwen's compaction point, idle times).

## Install

```powershell
.\install.ps1 -App "<folder of Qwen Code Desktop>"
```

Restart Qwen Code afterwards. Run the script again only if Qwen or this folder moves.

## Remove

```powershell
.\install.ps1 -Remove
```

Run it before deleting this folder: Qwen Code does not start while the variable points to a missing folder.

## Requirements

- Qwen Code Desktop on Windows.
- A local OpenAI-compatible server of Quasar or Strata at `http://127.0.0.1:8091` (the speed panel reads another address from `STRATA_URL`).

## License

MIT, see [LICENSE](LICENSE).
