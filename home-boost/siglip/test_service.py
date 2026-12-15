import base64
import io
import unittest

from PIL import Image


class ServiceTests(unittest.TestCase):
    def service(self):
        import service
        return service

    def candidate(self):
        out = io.BytesIO()
        Image.new('RGB', (8, 8), 'red').save(out, format='PNG')
        return {'id': 'one', 'image_base64': base64.b64encode(out.getvalue()).decode()}

    def test_payload_preserves_pixels_and_metadata(self):
        item = self.candidate()
        item['metadata'] = {'shot_id': 42}
        query, candidates, options, mode = self.service().validate_payload({'query': 'red', 'candidates': [item]})
        self.assertEqual(query, 'red')
        self.assertIsNone(options)
        self.assertEqual(mode, 'siglip2')
        self.assertEqual(candidates[0]['metadata'], {'shot_id': 42})
        self.assertEqual(self.service().decode_image(candidates[0]['image_base64']).getpixel((0, 0)), (255, 0, 0))

    def test_extra_queries_and_text_mode(self):
        service = self.service()
        _, _, options, mode = service.validate_payload({'query': 'car', 'candidates': [self.candidate()], 'queries': ['race car', ''],
                                                        'negative_queries': ['logo'], 'negative_weight': 0.5, 'text_mode': 'legacy'})
        self.assertEqual(options, {'queries': ['race car'], 'negatives': ['logo'], 'weight': 0.5})
        self.assertEqual(mode, 'legacy')
        self.assertEqual(service.text_processor_call('Red Car', 'siglip2'), (['red car'], dict(return_tensors='pt', padding='max_length', truncation=True, max_length=64)))
        with self.assertRaises(ValueError):
            service.validate_payload({'query': 'car', 'candidates': [self.candidate()], 'text_mode': 'other'})

    def test_bad_payloads_rejected(self):
        s = self.service()
        for payload in [
            {'query': ' ', 'candidates': [self.candidate()]},
            {'query': 'red', 'candidates': []},
            {'query': 'red', 'candidates': [self.candidate()] * 2},
            {'query': 'red', 'candidates': [{'id': 'x', 'image_base64': 'bad!'}]},
        ]:
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                s.validate_payload(payload)

    def test_no_urls_or_arbitrary_files(self):
        with self.assertRaises(ValueError):
            self.service().validate_payload({'query': 'red', 'candidates': [{'id': 'a', 'image_url': 'file:///secret'}]})

    def test_config_bounds(self):
        s = self.service()
        self.assertEqual(s.validate_config({'siglipConcurrency': 8})['siglipConcurrency'], 8)
        for cfg in [{'siglipConcurrency': 0}, {'siglipConcurrency': True}, {'enabled': 'yes'}, []]:
            with self.assertRaises(ValueError):
                s.validate_config(cfg)
        # Server syncs every PC Boost key; keys SigLIP does not use are ignored, not fatal.
        self.assertEqual(s.validate_config({'siglipConcurrency': 8, 'sceneWorkers': 6})['siglipConcurrency'], 8)

    def test_gpu_lock_wait_is_bounded(self):
        import threading
        lock = threading.Lock()
        lock.acquire()
        try:
            with self.assertRaises(TimeoutError):
                with self.service().timed_lock(lock, 0.01):
                    self.fail('Must not acquire busy lock')
        finally:
            lock.release()


if __name__ == '__main__':
    unittest.main()
