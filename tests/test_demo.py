import json
import unittest

from scripts.build_offline import OUTPUT, WEB, render


class DemoTests(unittest.TestCase):
    def test_demo_questions(self):
        ids = set()
        for bank in ['C1', 'C2']:
            data = json.loads((WEB / 'banks' / (bank.lower() + '_bank.json')).read_text(encoding='utf-8'))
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
            self.assertEqual(len(questions), 12)
            self.assertEqual({q['type'] for q in questions}, {'single', 'multi', 'judge'})
            for q in questions:
                self.assertRegex(q['id'], '^' + bank + '-DEMO-[0-9-]+$')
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
        for code in ['c1', 'c2']:
            self.assertEqual(html.count(f'id="embedded-bank-{code}"'), 1)
