"""vf-custom:ocr-rec-batch-v1 - recognition runs REC_BATCH text lines per call; engine construction is unchanged."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

TARGET = Path(__file__).with_name('service.py')
spec = importlib.util.spec_from_file_location('ocr_service_rec_batch', TARGET)
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)


class RecBatchTests(unittest.TestCase):
    def test_default_is_one_line_per_call(self):
        self.assertEqual(service.REC_BATCH, 1)

    def test_tuned_engine_sets_batch_on_every_new_instance_and_keeps_constructor(self):
        made = []

        class Engine:
            def __init__(self, max_instances=2):
                self.max_instances = max_instances

            def _new_instance(self):
                instance = SimpleNamespace(text_rec=SimpleNamespace(rec_batch_num=6))
                made.append(instance)
                return instance

        tuned = service.tuned(Engine)
        self.assertTrue(issubclass(tuned, Engine))
        engine = tuned(max_instances=4)
        self.assertEqual(engine.max_instances, 4)
        first, second = engine._new_instance(), engine._new_instance()
        self.assertEqual([first.text_rec.rec_batch_num, second.text_rec.rec_batch_num], [service.REC_BATCH] * 2)
        self.assertEqual(len(made), 2)

    def test_engines_without_instances_or_recogniser_are_left_alone(self):
        class Plain:
            pass

        self.assertIs(service.tuned(Plain), Plain)

        class NoRecogniser:
            def _new_instance(self):
                return SimpleNamespace()

        self.assertEqual(vars(service.tuned(NoRecogniser)()._new_instance()), {})

    def test_both_entry_points_use_the_tuned_engine(self):
        text = TARGET.read_text(encoding='utf-8')
        self.assertEqual(text.count('RapidOcrEngine = tuned(RapidOcrEngine)'), 2)


if __name__ == '__main__':
    unittest.main()
