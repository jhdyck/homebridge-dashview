"""Private line-oriented IPC. Only the Homebridge plugin talks to this worker."""
import asyncio
import base64
import json
import os
import sys
import time
from contextlib import aclosing, suppress
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace as Widget
from zoneinfo import ZoneInfo

import airplay
import daylight
import personal
import scene
import video
import weather
from homeview import player, SetupError

os.umask(0o077)


def send(**payload):
    print(json.dumps(payload,separators=(',', ':')),flush=True)


def encode(raw):
    return base64.b64encode(raw).decode('ascii')


class WorkHours:
    @staticmethod
    def matches(now):
        return (now.weekday()<4 and 9<=now.hour<17) or (now.weekday()==4 and 8<=now.hour<16)


class Dashboard:
    def __init__(self, config):
        self.config = config
        scene.EMPIRE = config['accent']
        scene.finish = config['finish']
        self.feed = personal.Feed()
        self.weather = weather.ForecastCache()
        self.zone = ZoneInfo(config['zone']) if config.get('zone') else None
        self.city = Widget(kind='weather',lat=config.get('lat'),lon=config.get('lon'),unit='C')
        self.agenda = Widget(kind='agenda',name=config['agenda'],work=[WorkHours()])
        self.list = Widget(kind='groceries',name=config['groceries'])
        self.current = self.key = self.live = None
        self.restart = False
        self.lock = asyncio.Lock()
        self.health = {}
        self.retry_at = 0

    def report(self,key,status):
        if self.config.get('diagnostics') and self.health.get(key)!=status:
            self.health[key] = status
            send(diagnostic=status)

    async def refresh(self):
        async with self.lock:
            now = datetime.now(self.zone) if self.zone else datetime.now().astimezone()
            date = (now.strftime('%A'),now.strftime('%B %d').replace(' 0',' '))
            forecast,status = self.weather.read(self.city)[:2] if self.zone else (None,'Set location')
            if self.zone:
                self.report('weather','weatherReady' if status=='Current' else 'weatherDelayed')
            if forecast:
                # Hourly details and the observation timestamp are not shown.
                forecast = {k:forecast[k] for k in ('code','day','temp','high','low')}
            events,agenda_status = self.feed.read(self.agenda,now)
            if events:
                events = dict(rows=events['rows'][:scene.list_capacity(scene.TODAY[2],True)])
            music,state = player.latest
            if music:
                # Album metadata still distinguishes artwork in the player.
                # A change to that hidden field alone needs no video restart.
                music = {k:v for k,v in music.items() if k!='album'}
            self.report('player','playerReady' if music else 'playerIdle')
            items,availability = self.feed.read(self.list,now)
            readings = [(None,date,'Current'),(self.city,forecast,status),
                        (self.agenda,events,agenda_status),(self.list,None if items is None else dict(rows=items),availability),
                        (None,music,state if not music else 'Current')]
            mode = self.config['theme']
            night = daylight.appearance(now,[self.city],mode)[0] if self.zone else int(mode=='dark')
            key = (readings,night)
            if key != self.key:
                fade = bool(self.live and self.key and self.key[1]!=night)
                updated = await asyncio.to_thread(video.CameraVideo,readings,scene.palette(night),fade,
                    seconds_bar=self.config.get('secondsBar',True),
                    swipe_indicators=self.config.get('swipeIndicators',True))
                if self.current and self.key[0][4][1]==music:
                    updated.scroll_start = self.current.scroll_start
                if self.live and self.config.get('diagnostics'):
                    send(diagnostic='redraw')
                self.current = updated
                self.key = key
            return self.current

    async def stream(self):
        try:
            while True:
                camera = await self.refresh()
                self.restart = False
                async with aclosing(video.animated(camera)) as frames:
                    first = True
                    async for packet in frames:
                        if self.current is not camera or self.restart:
                            break
                        # Intra-refresh frames depend on earlier pictures. Only
                        # a fresh encoder starts with an independently decodable IDR.
                        send(frame=encode(packet),keyframe=first)
                        first = False
        except Exception:
            send(streamError=True)

    async def stop(self):
        if self.live:
            self.live.cancel()
            with suppress(asyncio.CancelledError):
                await self.live
            self.live = None

    async def poll(self):
        while True:
            await asyncio.sleep(1-time.time()%1)
            try:
                await self.refresh()
            except Exception:
                # A transient rendering failure must not stop future polls,
                # including schedule expiries and the local midnight update.
                if self.config.get('diagnostics') and time.monotonic()>=self.retry_at:
                    send(diagnostic='refreshError')
                    self.retry_at = time.monotonic()+60

    async def command(self, msg):
        action = msg['action']
        if action=='location':
            self.zone = ZoneInfo(msg['zone'])
            self.city.lat,self.city.lon = msg['lat'],msg['lon']
            await self.refresh()
            return
        if action=='snapshot':
            camera = await self.refresh()
            return encode(await asyncio.to_thread(camera.snapshot,msg['width'],msg['height']))
        if action=='live':
            if not self.live or self.live.done():
                self.live = asyncio.create_task(self.stream())
        elif action=='keyframe':
            self.restart = True
        elif action=='stop':
            await self.stop()
        elif action=='sync':
            self.feed.push(msg['raw'])
            await self.refresh()
        elif action=='clear':
            self.feed.latest = None
            await self.refresh()
        elif action=='info':
            return player.info()
        else:
            return await player.command(msg)

    async def respond(self,msg):
        try:
            result = await self.command(msg)
            send(id=msg['id'],result=result)
        except SetupError as exc:
            send(id=msg['id'],error=str(exc))
        except Exception:
            send(id=msg['id'],error='DashView could not process this request.')


async def main():
    airplay.install()
    config = json.loads(sys.stdin.readline())
    player.start(Path(config['root']))
    dashboard = Dashboard(config)
    await dashboard.refresh()
    send(ready=video.FFMPEG)
    poll = asyncio.create_task(dashboard.poll())
    tasks = set()
    try:
        while line := await asyncio.to_thread(sys.stdin.readline):
            msg = json.loads(line)
            if msg['action'] in ('live','keyframe','stop','sync','clear'):
                await dashboard.respond(msg)
            else:
                task = asyncio.create_task(dashboard.respond(msg))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
    finally:
        poll.cancel()
        for task in tasks:
            task.cancel()
        await dashboard.stop()
        await player.stop()


if __name__=='__main__':
    asyncio.run(main())
