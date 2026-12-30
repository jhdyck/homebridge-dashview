"""One optional, read-only HomeView metadata connection per DashView instance."""
import asyncio
import base64
import io
import json
import re
import time
from importlib.util import find_spec
from contextlib import suppress
from ipaddress import IPv4Address, IPv4Network

from PIL import Image, ImageOps

from storage import write_atomic


AVAILABLE = find_spec('pyatv') is not None


class SetupError(Exception):
    """A safe message for the authenticated Settings page."""


def address(value):
    try:
        ip = IPv4Address(str(value))
        if any(ip in IPv4Network(n) for n in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')):
            return str(ip)
    except ValueError:
        pass
    raise SetupError('Enter the local IPv4 address of your HomeView.')


def cover(raw):
    if not raw or len(raw)>4*1024*1024:
        return None
    with Image.open(io.BytesIO(raw),formats=('JPEG','PNG','WEBP')) as img:
        if img.width*img.height>12000000:
            return None
        out = io.BytesIO()
        ImageOps.fit(img.convert('RGB'),(304,304)).save(out,'JPEG',quality=92)
        return base64.b64encode(out.getvalue()).decode('ascii')


async def artwork_only(request,handler):
    """Allow Apple artwork CDN images only. pyatv can also use local artwork."""
    import aiohttp
    url = request.url
    if (url.scheme!='https' or not (url.host or '').endswith('.mzstatic.com')
            or url.port!=443 or request.method!='GET'):
        raise aiohttp.ClientError('Unsupported artwork host')
    response = await handler(request)
    if (response.content_type not in ('image/jpeg','image/png','image/webp')
            or not 0<(response.content_length or 0)<=4*1024*1024):
        response.close()
        raise aiohttp.ClientError('Unsupported artwork')
    return response


def track(item,previous,now):
    """Anchor the progress bar once. Re-anchor on seek, pause or track change."""
    state = item.device_state.name
    if state not in ('Playing','Paused','Seeking'):
        return None
    def text(value):
        return ' '.join(str(value or '').split())[:180]
    def seconds(value):
        return int(value) if isinstance(value,(float,int)) and 0<=value<604800 else None
    current = dict(title=text(item.title) or 'Now Playing',artist=text(item.artist),
                   album=text(item.album),duration=seconds(item.total_time),
                   running=state=='Playing',position=seconds(item.position))
    if current['position'] is None:
        current['duration'] = None
    if previous and all(current[k]==previous[k] for k in ('title','artist','album','duration','running')):
        expected = previous['position']
        if expected is None and current['position'] is None:
            return previous
        if expected is not None and current['position'] is not None:
            if previous['running']:
                expected += now-previous['at']
            if abs(expected-current['position'])<=(3 if current['running'] else 0):
                return previous
    return dict(current,at=now)


async def find(host,identifier=None):
    import pyatv
    from pyatv.const import Protocol
    configs = await pyatv.scan(asyncio.get_running_loop(),hosts=[address(host)],
                               protocol=Protocol.AirPlay,timeout=4)
    for config in configs:
        service = config.get_service(Protocol.AirPlay)
        if (str(config.address)==host and service and service.identifier
                and service.properties.get('model','').startswith('HomeAccessory')
                and (identifier is None or identifier==service.identifier)):
            return config,service.identifier
    raise SetupError('HomeView not found. Check its IP address and AirPlay access on this network.')


class Disconnect:
    def __init__(self):
        self.event = asyncio.Event()

    def connection_lost(self,error):
        self.event.set()

    def connection_closed(self):
        self.event.set()


class Player:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.handler = self.expiry = self.worker = self.saved = None
        self.state = 'Not paired'
        # Publish one immutable snapshot for the renderer on its own thread.
        self.latest = (None,'Not paired')

    def start(self,root):
        self.path = root/'homeview.json'
        if AVAILABLE and self.path.exists():
            try:
                saved = json.loads(self.path.read_text())
                address(saved['host'])
                if all(isinstance(saved[k],str) and saved[k] for k in ('identifier','credentials','name')):
                    self.listen(saved)
            except (ValueError,TypeError,KeyError,SetupError):
                self.state = 'Pair again'

    def info(self):
        return dict(paired=bool(self.saved),pending=self.handler is not None,
                    name=self.saved['name'] if self.saved else '',status=self.state)

    async def cancel_pin(self):
        if self.expiry and self.expiry!=asyncio.current_task():
            self.expiry.cancel()
        self.expiry = None
        handler,self.handler = self.handler,None
        if handler:
            with suppress(Exception):
                await asyncio.wait_for(handler.close(),3)

    async def expire(self):
        await asyncio.sleep(120)
        async with self.lock:
            await self.cancel_pin()

    async def stop(self):
        await self.cancel_pin()
        if self.worker:
            self.worker.cancel()
            with suppress(asyncio.CancelledError):
                await self.worker
            self.worker = None
        self.saved = None
        self.latest = (None,'Not paired')
        self.state = 'Not paired'

    async def command(self,data):
        if self.lock.locked():
            raise SetupError('A connection request is already in progress.')
        async with self.lock:
            action = data.get('action')
            if action=='forget':
                self.path.unlink(missing_ok=True)
                await self.stop()
            elif action=='cancel':
                await self.cancel_pin()
            elif action in ('pair','finish'):
                if self.saved:
                    raise SetupError('Disconnect the paired HomeView first.')
                try:
                    async with asyncio.timeout(20):
                        if action=='pair':
                            await self.begin(address(data.get('host')))
                        else:
                            await self.finish(data.get('pin'))
                except (asyncio.CancelledError,SetupError):
                    await self.cancel_pin()
                    raise
                except Exception:
                    await self.cancel_pin()
                    raise SetupError('Pairing failed. Check AirPlay access and request a new PIN.') from None
            else:
                raise SetupError('Unknown HomeView request.')
            return self.info()

    async def begin(self,host):
        import pyatv
        from pyatv.const import Protocol
        from pyatv.protocols.airplay.auth import hap
        await self.cancel_pin()
        config,identifier = await find(host)
        # pyatv 0.18.0 (upstream #2894). This process pairs only as DashView.
        hap._AIRPLAY_HEADERS.setdefault('X-Apple-Client-Name','DashView')
        self.pending = dict(host=host,identifier=identifier,name=config.name[:80] or 'HomeView')
        self.handler = await pyatv.pair(config,Protocol.AirPlay,asyncio.get_running_loop(),name='DashView')
        await self.handler.begin()
        self.expiry = asyncio.create_task(self.expire())

    async def finish(self,pin):
        if not self.handler or not isinstance(pin,str) or not re.fullmatch('[0-9]{4}',pin):
            raise SetupError('Request a new PIN and enter all four digits.')
        self.handler.pin(int(pin))
        await self.handler.finish()
        if not self.handler.has_paired or not self.handler.service.credentials:
            raise SetupError('HomeView rejected the PIN. Request another PIN.')
        saved = dict(self.pending,credentials=self.handler.service.credentials)
        await self.cancel_pin()
        write_atomic(self.path,json.dumps(saved))
        self.listen(saved)

    def listen(self,saved):
        self.saved = saved
        self.state = 'Connecting'
        self.latest = (None,self.state)
        self.worker = asyncio.create_task(self.monitor(saved))

    async def monitor(self,saved):
        delay = 3
        while True:
            try:
                await self.session(saved)
            except Exception:
                # Do not log credentials, metadata or library exceptions.
                pass
            if self.state in ('Playing','Paused','Connected'):
                delay = 3
            self.state = 'Reconnecting'
            self.latest = (None,'HomeView offline')
            await asyncio.sleep(delay)
            delay = min(delay*2,60)

    async def session(self,saved):
        import aiohttp
        import pyatv
        from pyatv.const import Protocol
        from pyatv.settings import MrpTunnel
        from pyatv.storage.memory_storage import MemoryStorage
        async with aiohttp.ClientSession(middlewares=(artwork_only,),
                timeout=aiohttp.ClientTimeout(total=5)) as client:
            async with asyncio.timeout(20):
                config,_ = await find(saved['host'],saved['identifier'])
                config.set_credentials(Protocol.AirPlay,saved['credentials'])
                storage = MemoryStorage()
                settings = await storage.get_settings(config)
                # HomeView uses the AirPlay MRP channel (pyatv #2952).
                settings.protocols.airplay.mrp_tunnel = MrpTunnel.Force
                device = await pyatv.connect(config,asyncio.get_running_loop(),storage=storage,session=client)
            try:
                listener = Disconnect()
                device.listener = listener
                await self.observe(device.metadata,listener.event)
            finally:
                await asyncio.gather(*device.close(),return_exceptions=True)

    async def observe(self,metadata,lost):
        previous = artwork_key = art = None
        retry = 0
        while not lost.is_set():
            item = await asyncio.wait_for(metadata.playing(),8)
            current = track(item,previous,time.time())
            if current is None:
                self.state = 'Connected'
                self.latest = (None,'Nothing playing')
                artwork_key = art = None
            else:
                self.state = 'Playing' if current['running'] else 'Paused'
                artwork_id = None
                with suppress(Exception):
                    artwork_id = metadata.artwork_id
                key = (current['title'],current['album'],current['artist'],artwork_id)
                if key!=artwork_key:
                    artwork_key,art,retry = key,None,0
                self.latest = (dict(current,art=art),'Current')
                if not art and time.monotonic()>=retry:
                    retry = time.monotonic()+30
                    with suppress(Exception):
                        result = await asyncio.wait_for(metadata.artwork(width=304,height=304),6)
                        if result:
                            art = await asyncio.to_thread(cover,result.bytes)
                            self.latest = (dict(current,art=art),'Current')
            previous = current
            with suppress(TimeoutError):
                await asyncio.wait_for(lost.wait(),2)


player = Player()
