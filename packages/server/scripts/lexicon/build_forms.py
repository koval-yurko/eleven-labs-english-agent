"""Build data/forms.tsv.gz: every English single token wordfreq knows, with its Zipf frequency.

The spelling corrector's "is this a real word?" gate (docs/2026-12-05-add-word-typo-correction.md
§2.2). The lexicon holds dictionary headwords only, so `went`, `walked` and `cats` are not in it;
without these rows a corrector rewrites them (`went → want`). `pnpm lexicon:load` loads them into
`lexicon` with headword = false. They are never shown and never levelled.

wordfreq also lists common misspellings (`recieve` 2.75). That is fine: the corrector compares
frequencies, it does not test membership.

Usage (only wordfreq is needed, not the other lexicon sources):
    ./.venv/bin/python build_forms.py
"""

import gzip
import re
from pathlib import Path

from wordfreq import top_n_list, zipf_frequency

MIN_ZIPF = 1.5
TOKEN = re.compile(r"^[a-z][a-z'-]*$")
OUT = Path(__file__).parent / "data" / "forms.tsv.gz"


def main() -> None:
    rows = []
    for word in top_n_list("en", 10**6):
        if not TOKEN.match(word):
            continue
        zipf = zipf_frequency(word, "en")
        if zipf < MIN_ZIPF:
            break  # top_n_list is sorted by frequency, so nothing after this qualifies
        rows.append(f"{word}\t{zipf}")
    # mtime=0 so a rebuild with the same data gives the same bytes.
    with open(OUT, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
        gz.write(("\n".join(rows) + "\n").encode("utf-8"))
    print(f"wrote {len(rows)} forms to {OUT}")


if __name__ == "__main__":
    main()
