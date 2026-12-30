"""Offline rendering and motion checks with fabricated content."""
import asyncio
from contextlib import aclosing
import hashlib
import io
from pathlib import Path
import sys
import time
from types import SimpleNamespace as Widget
import unittest
from unittest.mock import patch
from datetime import datetime
from zoneinfo import ZoneInfo

from PIL import Image, features
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'renderer'))
import scene
from typography import icon
import video
import worker


def readings(title='Team meeting', music=None, count=3):
    return [
        (Widget(kind='clock'),('Tuesday','December 29'),'Current'),
        (Widget(kind='weather',unit='C'),dict(temp=3,code=2,day=True,low=-2,high=4),'Current'),
        (Widget(kind='agenda',name='Agenda'),dict(rows=[('10:00 AM',title,'personal',True),
          ('Tomorrow · 2:30 PM','Book club','personal',False)]),'Current'),
        (Widget(kind='groceries',name='Groceries'),dict(rows=['Pears','Dill','Iced tea']*count),'Current'),
        (Widget(kind='music_sample'),music,'Current' if music else 'Nothing playing')]


class Tests(unittest.IsolatedAsyncioTestCase):
    def test_original_pixels(self):
        for night,expected in enumerate(EXPECTED):
            image=scene.render(readings(),theme=scene.palette(night))
            self.assertEqual(hashlib.sha256(image.tobytes()).hexdigest(),expected)

    def test_footer_controls(self):
        for bar in (True,False):
            for indicators in (True,False):
                image=scene.render(readings(),seconds_bar=bar,swipe_indicators=indicators)
                off=scene.render(readings(),seconds_bar=False,swipe_indicators=False)
                for box,visible in [((104,1016,984,1021),bar),((432,1064,656,1072),indicators),
                                    ((792,16,880,24),indicators),((250,850,830,990),False)]:
                    self.assertEqual(image.crop(box).tobytes()!=off.crop(box).tobytes(),visible)

    async def test_hidden_bar_and_progressive_refresh(self):
        camera=video.CameraVideo(readings(),scene.DAY,seconds_bar=False,swipe_indicators=False)
        with patch.object(scene,'seconds_mask',side_effect=AssertionError("Hidden bar was drawn")):
            async with aclosing(video.animated(camera)) as stream:
                async with asyncio.timeout(12):
                    first=await anext(stream)
                    self.assertGreater(len(first),100000)
                    # Cross two former full-picture refresh boundaries.
                    for _ in range(video.GOP*2+2):
                        frame=await anext(stream)
                        self.assertLess(len(frame),60000)
        camera.folder.cleanup()

    def test_colour(self):
        self.assertNotEqual(icon('⏰',29).tobytes(),icon('🧠',29).tobytes())
        img=scene.render(readings('⏰ Morning call'))
        self.assertTrue(any(r>g+60 for r,g,b in img.crop((129,420,157,458)).get_flattened_data()))

    async def test_date(self):
        config=dict(accent='#b42c2c',finish='silver',agenda='Agenda',groceries='Groceries',
                    dateName=True,zone='America/Toronto',theme='light')
        d=worker.Dashboard(config)
        d.weather.read=lambda _: (None,'Loading',10)
        with patch.object(worker,'datetime') as dt, patch.object(worker,'send') as send:
            for day in (29,30):
                dt.now.return_value=datetime(2026,12,day,0,0,tzinfo=ZoneInfo('America/Toronto'))
                await d.refresh()
            self.assertEqual(send.call_count,2)
            send.assert_called_with(name='Wednesday, December 30')
            self.assertIsNone(d.key[0][0][1])
            d.config['dateName']=False
            await d.refresh()
            self.assertEqual(d.key[0][0][1],('Wednesday','December 30'))

    def test_scheduled_expiry(self):
        from personal import Feed
        feed = Feed()
        feed.push('{"events":[{"title":"Meeting","source":"personal","start":100,"end":300,"visible_until":200},{"title":"Home","source":"personal","start":150,"end":400}],"groceries":[]}')
        def labels(t):
            data,_ = feed.read(Widget(kind='agenda',work=[]),datetime.fromtimestamp(t,ZoneInfo("UTC")))
            return [row[1] for row in data['rows']]
        self.assertEqual(labels(199),['Meeting','Home'])
        self.assertEqual(labels(200),['Home'])

    def test_subpixel_motion(self):
        self.assertEqual(len({scene.seconds_mask(10+i/30).tobytes() for i in range(30)}),30)

    async def test_motion(self):
        track=dict(title='🎧 '+'Very long song title '*3,artist='Example',album='Album',
                   position=20,duration=180,at=time.time(),running=True)
        cam=video.CameraVideo(readings('⏰ Meeting',track),scene.palette(1),True)
        self.assertEqual(Image.open(io.BytesIO(cam.snapshot(1088,1088))).size,(1088,1088))
        self.assertEqual(len(cam.strips),2)
        async with aclosing(video.animated(cam)) as stream:
            async with asyncio.timeout(12):
                for i in range(64):
                    data=await anext(stream)
                    self.assertTrue(data.startswith(bytes.fromhex('0000000109')))


EXPECTED = ['ef191d0bfaa2b987de8cc8e4b716202320bf39fc2adbf46e82283c0dddeb5b59', '73c21941ab8f973ccb2a4db9329c0748fc204e90f749f4b36aee5f0762e168d4']
# Pillow uses simpler text shaping on hosts without the optional FriBidi library.
# Both reference pairs are from the original renderer on the same host.
if not features.check('raqm'):
    EXPECTED = ['8184bb30ef20fc0057ee27bc8316c94aa37210edc8eb6dafc08ec6dbde2b6c0b',
                '3bf6a59dc340932d04aa8ec034d1fbaf6413ee879552d7740df048019c9dc694']
if __name__=='__main__':
    unittest.main()
