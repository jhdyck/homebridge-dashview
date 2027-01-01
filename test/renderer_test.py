"""Offline rendering and motion checks with fabricated content."""
import asyncio
from contextlib import aclosing
import hashlib
import json
import io
import re
from pathlib import Path
import sys
import time
import subprocess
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
        (Widget(kind='agenda',name='Agenda'),dict(rows=[('10:00 AM',title,True),
          ('Tomorrow · 2:30 PM','Book club',False)]),'Current'),
        (Widget(kind='groceries',name='Groceries'),dict(rows=['Pears','Dill','Iced tea']*count),'Current'),
        (Widget(kind='music_sample'),music,'Current' if music else 'Nothing playing')]


class Tests(unittest.IsolatedAsyncioTestCase):
    def test_light_and_dark_frames(self):
        for night,expected in enumerate(EXPECTED):
            image=scene.render(readings(),theme=scene.palette(night))
            self.assertEqual(hashlib.sha256(image.tobytes()).hexdigest(),expected)

    def test_calendar_titles_keep_their_size(self):
        original = scene.ImageDraw.ImageDraw.text
        titles = []
        def record(draw, xy, text, *args, **kwargs):
            if text.startswith(('Meeting', 'Book club')):
                titles.append((text,kwargs['font'].size))
            return original(draw,xy,text,*args,**kwargs)
        with patch.object(scene.ImageDraw.ImageDraw,'text',record):
            scene.render(readings('Meeting with a very long title '*3))
        self.assertTrue(any(t.endswith('…') for t,_ in titles))
        self.assertIn(('Book club',29),titles)
        self.assertEqual({size for _,size in titles},{29})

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
                    # Exercise two refresh cycles.
                    for _ in range(video.GOP*2+2):
                        frame=await anext(stream)
                        self.assertLess(len(frame),60000)
        camera.folder.cleanup()

    def test_snapshots_keep_first_page_and_neutral_seconds_track(self):
        data=readings()
        data[3][1]['rows']=[f'Item {i}' for i in range(200)]
        camera=video.CameraVideo(data,scene.DAY)
        self.addCleanup(camera.folder.cleanup)
        video.camera_command(camera,10)
        with patch.object(video.time,'time',return_value=30):
            for size in ((640,360),(320,240),(360,640),(1920,1080),(4096,4096)):
                image=Image.open(io.BytesIO(camera.snapshot(*size)))
                edge=min(1088,*size)
                self.assertEqual(image.size,(edge,edge))
                self.assertGreater(min(image.getpixel((1,edge//2))),50)
            mid=camera.snapshot(1088,1088)
        with patch.object(video.time,'time',return_value=59.9), patch.object(video.Image,'open',side_effect=AssertionError):
            self.assertEqual(mid,camera.snapshot(1088,1088))
        self.assertEqual(camera.scroll_start,10)
        self.assertNotEqual(video.clock_frame(camera,30),video.clock_frame(camera,59.9))
        # Reconstruct the opening crop independently from the live layers.
        path,rect,_=camera.strips[0]
        with Image.open(camera.source) as base, Image.open(path) as strip:
            scene.paste_rows(base,rect,strip,0)
            expected=io.BytesIO()
            base.save(expected,'JPEG',quality=93,subsampling=0)
            self.assertEqual(mid,expected.getvalue())
        for night in (0,1):
            theme=scene.palette(night)
            on=video.CameraVideo(readings(count=1),theme)
            off=video.CameraVideo(readings(count=1),theme,seconds_bar=False)
            for cam in (on,off):
                self.addCleanup(cam.folder.cleanup)
            enabled=Image.open(io.BytesIO(on.snapshot(1088,1088)))
            hidden=Image.open(io.BytesIO(off.snapshot(1088,1088)))
            for x in (120,540,960):
                rgb=enabled.getpixel((x,1018))
                self.assertLess(max(rgb)-min(rgb),16)
                self.assertNotEqual(rgb,hidden.getpixel((x,1018)))
            self.assertFalse(any(video.clock_frame(off,45)))

    def test_scroll_interpolation_survives_h264(self):
        camera=video.CameraVideo(readings(),scene.DAY)
        self.addCleanup(camera.folder.cleanup)
        _,(x,y,w,h),_=camera.strips[0]
        # Decode a second of scrolling, two seconds at the top and a
        # second of resumed motion. Include the loop boundary itself.
        start=2+camera.strips[0][2]/video.SCROLL_SPEED-1
        masks=b''.join(video.clock_frame(camera,start+i/30) for i in range(120))
        encoded=subprocess.check_output(video.camera_command(camera,start),input=masks,timeout=15)
        # Only inspect the moving rows. Exclude the seconds bar and static base.
        pixels=subprocess.check_output([video.FFMPEG,'-v','error','-f','h264','-i','pipe:0',
            '-vf',f'crop={w}:{h}:{x}:{y},format=gray','-f','rawvideo','pipe:1'],input=encoded,timeout=15)
        self.assertEqual(len(pixels),120*w*h)
        frames=[Image.frombytes('L',(w,h),pixels[n:n+w*h]) for n in range(0,len(pixels),w*h)]
        from PIL import ImageChops
        changes=[sum(i*v for i,v in enumerate(ImageChops.difference(a,b).histogram())) for a,b in zip(frames,frames[1:])]
        moving=changes[:30]+changes[90:]
        self.assertGreater(min(moving),max(moving)*0.35)
        # Allow minor compression noise in the stationary crop.
        self.assertLess(max(changes[30:90]),min(moving)*0.15)
        self.assertLess(max(changes),w*h*12)

    def test_native_homekit_slice_layout(self):
        # Inspect the wire format of opening and recovery IDRs,
        # ordinary frames and the progressive refresh boundary.
        camera=video.CameraVideo(readings(),scene.DAY)
        self.addCleanup(camera.folder.cleanup)
        for start,count in [(3,video.GOP+2),(8,2)]:
            masks=b''.join(video.clock_frame(camera,start+i/30) for i in range(count))
            raw=subprocess.check_output(video.camera_command(camera,start),input=masks,timeout=15)
            frames=raw.split(bytes.fromhex('0000000109'))[1:]
            self.assertEqual(len(frames),count)
            for i,frame in enumerate(frames):
                types=[nal[0]&31 for nal in re.split(b'\x00\x00\x01',frame)[1:] if nal]
                if i==0:
                    self.assertEqual(types[:2],[7,8])
                self.assertEqual([t for t in types if 1<=t<=5],[5,5] if i==0 else [1,1])

    def test_damaged_slice_clears_at_recovery_picture(self):
        camera=video.CameraVideo(readings(),scene.DAY)
        self.addCleanup(camera.folder.cleanup)
        _,(x,y,w,h),_=camera.strips[0]
        def segment(start,count):
            masks=b''.join(video.clock_frame(camera,start+i/30) for i in range(count))
            return subprocess.check_output(video.camera_command(camera,start),input=masks,timeout=15)
        def decode(raw):
            return subprocess.check_output([video.FFMPEG,'-v','quiet','-threads','1',
                '-f','h264','-i','pipe:0','-vf',f'crop={w}:{h}:{x}:{y},format=gray',
                '-f','rawvideo','pipe:1'],input=raw,timeout=15)
        before=segment(3,30)
        after=segment(4,10)
        frames=before.split(bytes.fromhex('0000000109'))
        self.assertEqual(len(frames),31)
        # A missing FU-A fragment makes its containing slice unusable.
        # Leave neighbouring slices and the other frames intact.
        frame=frames[12]
        starts=[m.start() for m in re.finditer(b'\x00\x00\x01[\x41\x61]',frame)]
        self.assertEqual(len(starts),2)
        frames[12]=frame[:starts[0]]+frame[starts[1]:]
        damaged=bytes.fromhex('0000000109').join(frames)
        clean=decode(before+after)
        repaired=decode(damaged+after)
        self.assertEqual(len(clean),40*w*h)
        self.assertEqual(len(repaired),len(clean))
        self.assertNotEqual(repaired[:30*w*h],clean[:30*w*h])
        self.assertEqual(repaired[30*w*h:],clean[30*w*h:])

    def test_colour(self):
        self.assertNotEqual(icon('⏰',29).tobytes(),icon('🧠',29).tobytes())
        img=scene.render(readings('⏰ Morning call'))
        self.assertTrue(any(r>g+60 for r,g,b in img.crop((129,420,157,458)).get_flattened_data()))

    async def test_date(self):
        config=dict(accent='#b42c2c',finish='silver',agenda='Agenda',groceries='Groceries',
                    zone='Europe/Paris',theme='light')
        d=worker.Dashboard(config)
        d.weather.read=lambda _: (None,'Loading',10)
        with patch.object(worker,'datetime') as dt, patch.object(worker,'send') as send:
            for day in (29,30):
                dt.now.return_value=datetime(2026,12,day,0,0,tzinfo=ZoneInfo('Europe/Paris'))
                await d.refresh()
                self.assertEqual(d.key[0][0][1],('Tuesday' if day==29 else 'Wednesday',f'December {day}'))
                d.current.folder.cleanup()
            send.assert_not_called()

    def test_forecast_refresh_does_not_flash_delayed(self):
        cache=worker.weather.ForecastCache()
        city=Widget(lat=1,lon=2)
        with patch.object(cache.pool,'submit') as submit, patch.object(worker.weather.time,'monotonic',return_value=1000):
            cache.entries[(1,2)]=({'temp':3},1000,100,False)
            self.assertEqual(cache.read(city)[1],'Current')
            submit.assert_called_once()
            cache.entries[(1,2)]=({'temp':3},1000,80,True)
            self.assertEqual(cache.read(city)[1],'Delayed')
            cache.entries[(1,2)]=({'temp':3},1180,100,False)
            self.assertEqual(cache.read(city)[1],'Delayed')

    def test_concurrent_events_and_exclusive_end(self):
        from personal import Feed
        feed = Feed()
        def event(name,start,end,all_day=False):
            return dict(title=name,source='personal',start=start,end=end,all_day=all_day)
        feed.push(json.dumps(dict(groceries=[],events=[
            event('Festival',0,172800,True), event('Holiday',86400,172800,True),
            event('Overnight',85000,90000), event('Call',86400,86460),
            event('Next day',172800,259200,True)])))
        def rows(t):
            data,_=feed.read(Widget(kind='agenda'),datetime.fromtimestamp(t,ZoneInfo('UTC')))
            return data['rows']
        self.assertEqual([r[2] for r in rows(86399)],[True,True,False,False,False])
        self.assertEqual([r[2] for r in rows(86400)],[True,True,True,True,False])
        self.assertEqual([r[1] for r in rows(86460)],['Festival','Overnight','Holiday','Next day'])
        self.assertEqual(rows(172800),[('All day','Next day',True)])
        data=readings()
        data[2][1]['rows']=rows(86400)
        with patch.object(scene,'label',wraps=scene.label) as label:
            scene.render(data)
        self.assertEqual(sum(call.args[3]=='Now' for call in label.call_args_list),4)

    def test_weather_units(self):
        config=dict(accent='#B42C2C',finish='silver',agenda='Agenda',groceries='Groceries')
        for unit,expected in [(None,['3°','-2°','4°']),('C',['3°','-2°','4°']),
                              ('F',['37°','28°','39°']),('invalid',['3°','-2°','4°'])]:
            dashboard=worker.Dashboard(config if unit is None else dict(config,temperatureUnit=unit))
            data=readings()
            data[1]=(dashboard.city,*data[1][1:])
            with patch.object(scene,'label',wraps=scene.label) as label:
                scene.render(data)
            self.assertEqual([c.args[3] for c in label.call_args_list if c.args[3].endswith('°')],expected)

    def test_scheduled_expiry(self):
        from personal import Feed
        feed = Feed()
        feed.push('{"events":[{"title":"Meeting","source":"personal","start":100,"end":300,"visible_until":200},{"title":"Home","source":"personal","start":150,"end":400}],"groceries":[]}')
        def labels(t):
            data,_ = feed.read(Widget(kind='agenda'),datetime.fromtimestamp(t,ZoneInfo("UTC")))
            return [row[1] for row in data['rows']]
        self.assertEqual(labels(199),['Meeting','Home'])
        self.assertEqual(labels(200),['Home'])

    def test_subpixel_motion(self):
        self.assertEqual(len({scene.seconds_mask(10+i/30).tobytes() for i in range(30)}),30)

    def test_progress_and_two_lines(self):
        track=dict(title='Morning',artist='Example',album='Long album name '*8,
                   position=50,duration=100,at=10,running=False)
        with patch.object(scene,'music_line',wraps=scene.music_line) as line:
            cam=video.CameraVideo(readings(music=track,count=1),scene.DAY,seconds_bar=False)
        self.addCleanup(cam.folder.cleanup)
        self.assertEqual([c.args[5] for c in line.call_args_list],['Morning','Example'])
        self.assertFalse(cam.strips)
        x,y,w,h=cam.bars[0]['rect']
        mask=video.progress_mask(cam.bars[0],500)
        self.assertEqual(mask.getbbox(),(0,0,w//2,h))
        for col in (0,w//2-1):
            self.assertEqual([mask.getpixel((col,row)) for row in (0,h//2,h-1)],[0,255,0])
        frame=video.clock_frame(cam,500)
        width,height=scene.SECONDS_BAR[2:]
        packed=Image.frombytes('L',(width,height+1+h+1),frame)
        self.assertIsNone(packed.crop((0,0,width,height+1)).getbbox())
        self.assertEqual(packed.crop((0,height+1,w,height+h+2)),mask)
        snap=Image.open(io.BytesIO(cam.snapshot(1088,1088)))
        r,g,_=snap.getpixel((x+w//4,y+2))
        self.assertGreater(r-g,70)
        encoded=subprocess.check_output(video.camera_command(cam,500),input=frame*3,timeout=15)
        pixels=subprocess.check_output([video.FFMPEG,'-v','error','-f','h264','-i','pipe:0',
            '-frames:v','1','-vf',f'crop={w}:{h+1}:{x}:{y},format=rgb24','-f','rawvideo','pipe:1'],
            input=encoded,timeout=15)
        rgb=Image.frombytes('RGB',(w,h+1),pixels)
        r,g,_=rgb.getpixel((w//4,2))
        self.assertGreater(r-g,70)
        r,g,_=rgb.getpixel((3*w//4,2))
        self.assertLess(abs(r-g),40)

    async def test_motion(self):
        track=dict(title='🎧 '+'Very long song title '*3,artist='Example',album='Album',
                   position=20,duration=180,at=time.time(),running=True)
        cam=video.CameraVideo(readings('⏰ Meeting',track),scene.palette(1),True)
        self.addCleanup(cam.folder.cleanup)
        self.assertEqual(Image.open(io.BytesIO(cam.snapshot(1088,1088))).size,(1088,1088))
        self.assertEqual(len(cam.strips),2)
        async with aclosing(video.animated(cam)) as stream:
            async with asyncio.timeout(12):
                for i in range(64):
                    data=await anext(stream)
                    self.assertTrue(data.startswith(bytes.fromhex('0000000109')))


EXPECTED = ['ef191d0bfaa2b987de8cc8e4b716202320bf39fc2adbf46e82283c0dddeb5b59', '73c21941ab8f973ccb2a4db9329c0748fc204e90f749f4b36aee5f0762e168d4']
# Pillow uses simpler text shaping on hosts without the optional FriBidi library.
if not features.check('raqm'):
    EXPECTED = ['8184bb30ef20fc0057ee27bc8316c94aa37210edc8eb6dafc08ec6dbde2b6c0b',
                '3bf6a59dc340932d04aa8ec034d1fbaf6413ee879552d7740df048019c9dc694']
if __name__=='__main__':
    unittest.main()
