import json
import unittest
from html import unescape

from scripts.build_offline import OUTPUT, read_banks, render


class DemoTests(unittest.TestCase):
    def test_demo_questions(self):
        for entry in read_banks():
            ids = set()
            bank, data = entry['id'], entry['data']
            self.assertEqual(data['meta']['bank'], bank)
            self.assertEqual(len(data['items']), data['meta']['directory_total'])
            questions = []
            for pos, item in enumerate(data['items'], start=1):
                self.assertEqual(item['page_no'], pos)
                if item['kind'] == 'case':
                    self.assertTrue(item['background'])
                    self.assertTrue(item['sub_questions'])
                    for i, q in enumerate(item['sub_questions'], start=1):
                        self.assertEqual(i, q['sub_no'])
                        questions.append(q)
                else:
                    self.assertEqual(item['kind'], 'question')
                    questions.append(item)
            self.assertTrue(questions)
            for q in questions:
                self.assertRegex(q['id'], r'^[\w.-]{1,80}$')
                self.assertNotIn(q['id'], ids)
                ids.add(q['id'])
                self.assertTrue(q['stem'] and q['explanation'])
                keys = [option['key'] for option in q['options']]
                self.assertEqual(keys, list('ABCDEF'[:len(keys)]))
                self.assertTrue(all(option['text'] for option in q['options']))
                answer = set(q['answer'])
                self.assertTrue(answer <= set(keys))
                self.assertEqual(len(answer), len(q['answer']))
                if q['type'] == 'multi':
                    self.assertGreater(len(answer), 1)
                else:
                    self.assertEqual(len(answer), 1)

    def test_offline_file(self):
        html = render()
        self.assertEqual(OUTPUT.read_text(encoding='utf-8'), html)
        self.assertNotIn('EMBEDDED_BANK_SLOT', html)
        self.assertNotIn('<script src=', html)
        license_text = html.split('<pre id="licenseText">', 1)[1].split('</pre>', 1)[0]
        self.assertEqual(unescape(license_text), (OUTPUT.parent / 'LICENSE').read_text(encoding='utf-8'))
        marker = 'id="embedded-catalog">'
        embedded = json.loads(html.split(marker, 1)[1].split('</script>', 1)[0])
        self.assertEqual(embedded, read_banks())
        for entry in embedded:
            self.assertEqual(entry['data']['meta']['bank'], entry['id'])
