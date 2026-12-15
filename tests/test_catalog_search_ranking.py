"""Ranking, stable ties and excerpts must be unchanged when pruning candidates."""
import random
import unittest

from vault_rag.catalog import Catalog, tokens


def reference(entries, query, limit):
    terms = tokens(query)
    rows = []
    for entry in entries.values():
        text = (entry['path'] + ' ' + entry['title'] + ' ' + entry['body']).lower()
        score = sum(1 for term in terms if term in text) + 3 * sum(
            1 for term in terms if term in entry['title'].lower())
        if score:
            at = min(text.find(term) for term in terms if term in text)
            rows.append(dict(path=entry['path'], title=entry['title'], score=score,
                             excerpt=entry['body'][max(0, at - 80):at + 200], directory=False))
    return sorted(rows, key=lambda row: -row['score'])[:limit]


class SearchRankingTests(unittest.TestCase):
    def test_optimized_search_matches_exhaustive_reference(self):
        catalog = Catalog(None)
        words = ['海岸', '雫', 'かな', 'Studio', 'STUDIO', 'Hello', 'blue-4', '007', '岩石', 'İ', 'K', '_', '']
        rng = random.Random(123)
        for i in range(180):
            name = f'Notes/{rng.choice(words)}/{i:03d}.md'
            catalog.entries[name] = dict(path=name, title=rng.choice(words),
                                         body=' '.join(rng.choices(words, k=113)))
        for query in ('', '🎉', 'stUdio', '雫 かな', '蓝色海岸', '007', 'Notes/Studio', 'studio studio',
                      '007 雫', 'hello 007', 'blue-4', 'k i', '_', 'not-present-anywhere'):
            for limit in (None, -1, 0, 1, 9, 40, 300):
                with self.subTest(query=query, limit=limit):
                    self.assertEqual(catalog.search(query, limit), reference(catalog.entries, query, limit))
