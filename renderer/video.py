"""One paced, shared 1088-square video source. Rebuild only on content changes."""
import asyncio
import io
import tempfile
import time
from contextlib import suppress
from pathlib import Path

from PIL import Image
from imageio_ffmpeg import get_ffmpeg_exe
import scene

FPS = 30
FFMPEG = get_ffmpeg_exe()
SCROLL_SPEED = 18
# Advance horizontal titles by one pixel per output frame. Fractional crop
# offsets would round to a repeating pattern of short and long steps.
TITLE_SPEED, SCROLL_HOLD = FPS, 2
# A four-second cycle keeps progressive refresh near the bandwidth of
# the old two-second IDRs. Joining viewers request a fresh IDR directly.
GOP = 4*FPS
FADE_SECONDS = 2


def elapsed(bar,now):
    return max(0,bar['position']+(now-bar['at'] if bar['running'] else 0))


def progress_mask(bar,now):
    return scene.bar_mask(bar['rect'],elapsed(bar,now)/bar['duration'])


def clock_frame(source,now):
    # Stack both live progress masks on the existing small clock input.
    _,_,width,height = scene.SECONDS_BAR
    enabled = source.options['seconds_bar']
    if not source.bars:
        return scene.seconds_mask(now).tobytes() if enabled else bytes(width*(height+1))
    mask = Image.new('L',(width,height+1+sum(b['rect'][3]+1 for b in source.bars)))
    if enabled:
        mask.paste(scene.seconds_mask(now),(0,0))
    y = height+1
    for bar in source.bars:
        mask.paste(progress_mask(bar,now),(0,y))
        y += bar['rect'][3]+1
    return mask.tobytes()


class CameraVideo:
    def __init__(self, readings, theme, fade=False, *, seconds_bar=True, swipe_indicators=True):
        scrolls = []
        self.options = dict(seconds_bar=seconds_bar,swipe_indicators=swipe_indicators)
        self.scroll_start = None
        base = scene.render(readings,scrolls,theme,**self.options)
        self.theme = theme
        self.bars = []
        data = readings[4][1]
        if data and data.get('duration'):
            self.bars.append(dict(rect=scene.progress_rect(scene.TODAY[4]),
                                  **{k:data[k] for k in ('duration','position','at','running')}))
        self.folder = tempfile.TemporaryDirectory(prefix='dashview-')
        self.source = Path(self.folder.name)/'base.png'
        base.save(self.source,compress_level=1)
        self.still = base
        self.strips = []
        self.horizontal = set()
        self.transition = None
        for index,(rect,strip) in enumerate(scrolls):
            path = self.source.with_name(f'rows-{index}.png')
            strip.save(path,compress_level=2)
            distance = strip.height-rect[3]
            if strip.width>rect[2]:
                self.horizontal.add(index)
                distance = strip.width-rect[2]
            else:
                # The live base is already on disk without the moving rows.
                # Paint the first page once for stills, while the strip is
                # in memory. Even a 200-item list needs no PNG reads later.
                scene.paste_rows(self.still,rect,strip)
            self.strips.append((path,rect,distance))
        if fade:
            transition(self,readings)

    def motion(self,index,distance,now):
        horizontal = index in self.horizontal
        speed = TITLE_SPEED if horizontal else SCROLL_SPEED
        cycle = SCROLL_HOLD+distance/speed
        phase = (now-(self.scroll_start or now) if horizontal else now)%cycle
        return speed,cycle,phase

    def snapshot(self,w,h):
        now = time.time()
        image = self.still.copy()
        for i,(path,rect,distance) in enumerate(self.strips):
            if i not in self.horizontal:
                continue
            speed,_,phase = self.motion(i,distance,now)
            with Image.open(path) as strip:
                scene.paste_rows(image,rect,strip,max(0,phase-SCROLL_HOLD)*speed)
        for bar in self.bars:
            x,y,bar_width,bar_height = bar["rect"]
            image.paste(self.theme.accent,(x,y,x+bar_width,y+bar_height+1),progress_mask(bar,now))
        # Keep the neutral track painted by the footer when enabled.
        # Only the live clock input adds the moving seconds fill.
        # Home crops its own tiles. Never bake a 16:9 or 4:3 matte into a JPEG.
        edge = min(w,h,image.width)
        if edge != image.width:
            image = image.resize((edge,edge),Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        # Full-resolution stills avoid resampling. Keep the colour detail
        # of small type while moderating the cost of the textured background.
        image.save(buf,'JPEG',quality=93 if edge==image.width else 97,subsampling=0)
        return buf.getvalue()


def transition_ink(theme):
    # Apply the departing palette only to exact RGB matches in the clock
    # and text tiles. Antialiasing is in their separate alpha channel.
    old = scene.palette(1-theme.night)
    filters = []
    for i,channel in enumerate("rgb"):
        def value(color):
            return int(color[1+2*i:3+2*i],16)
        expression = 'val'
        for name in ('hand','text','detail'):
            new,prior = value(getattr(theme,name)),value(getattr(old,name))
            expression = f'if(eq(val,{new}),{prior},{expression})'
        filters.append(f"{channel}='{expression}'")
    return 'lutrgb='+':'.join(filters)+f":enable='lt(t,{FADE_SECONDS/2})',"


def camera_command(camera, scroll_time):
    rate = str(FPS)
    cmd = [FFMPEG,'-nostdin','-v','error','-filter_complex_threads','2',
           '-framerate',rate,'-i',str(camera.source)]
    stamp = f'settb=1/{FPS},setpts=N'
    # Sharpen the still once, before the loop. Preserve text edges and grain
    # without filtering 1088 square pixels again for each tick of the clock.
    graph = ['[0:v]scale=out_color_matrix=bt709:out_range=tv:flags=lanczos+accurate_rnd,'
             'format=yuv420p,unsharp=3:3:0.23:3:3:0.30,'
             'loop=loop=-1:size=1:start=0,'+stamp+'[base]']
    fading = camera.transition and time.monotonic()-camera.transition[0]<FADE_SECONDS
    last = 'base'
    ink = ''
    if fading:
        # The two halves meet at the same material brightness.
        # Keep type legible by switching inks at that boundary.
        half = FADE_SECONDS*FPS//2
        for i,path in enumerate(camera.transition[1],1):
            cmd += ['-framerate',rate,'-i',str(path)]
            frames = half if i!=3 else half*2
            fade = '' if i==2 else f',fade=t=out:s={frames-half}:n={half}:alpha=1'
            graph.append(f'[{i}:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,'
                         f'loop=loop={frames-1}:size=1:start=0,{stamp}{fade}[key{i}]')
        for i in (3,2,1):
            graph.append(f'[{last}][key{i}]overlay=eof_action=pass:repeatlast=0[phase{i}]')
            last = f'phase{i}'
        # Swap only the neutral ink at mid-fade, preserving alpha,
        # accent red and the position of each moving element.
        ink = transition_ink(camera.theme)
    if camera.scroll_start is None:
        camera.scroll_start = scroll_time
    for i,(path,(x,y,w,h),distance) in enumerate(camera.strips):
        # Loop a single decoded strip and slide its viewport. No new
        # text rendering or file reads on individual animation frames.
        cmd += ['-framerate',rate,'-i',str(path)]
        stream = cmd.count("-i")-1
        horizontal = i in camera.horizontal
        speed,cycle,phase = camera.motion(i,distance,scroll_time)
        offset = f"max(0,mod(t+{phase:.9f},{cycle:.9f})-{SCROLL_HOLD})*{speed}"
        source = f"[{stream}:v]format=rgba,loop=loop=-1:size=1:start=0,{stamp},"
        if horizontal:
            edge = "min(1,(W-1-X)/14)"
            graph.append(source+f"crop={w}:{h}:'{offset}':0:exact=1,split=2[rgba{i}][color{i}]")
        else:
            edge = "min(1,min(Y,H-1-Y)/14)"
            # 18 px/s at 30 fps advances by 0.6 px per frame. Interpolate
            # neighbouring rows of just the viewport, including emoji and
            # alpha. Compute the uniform weight on a tiny mask, once per tick.
            top = f"min({distance-1},floor({offset}))"
            fraction = f"round(255*({offset}-{top}))".replace("mod(t+","mod(T+")
            weight = ':'.join(f"{c}='{fraction}'" for c in "rgba")
            graph.append(source+f"crop={w}:{h+1}:0:'{top}':exact=1,format=gbrap,split[a{i}][b{i}]")
            graph.append(f"[a{i}]crop={w}:{h}:0:0[upper{i}]")
            graph.append(f"[b{i}]crop={w}:{h}:0:1[lower{i}]")
            graph.append(f"nullsrc=s=4x4:r={rate},format=gbrap,geq={weight},"
                         f"scale={w}:{h}:flags=neighbor,format=gbrap[weight{i}]")
            graph.append(f"[upper{i}][lower{i}][weight{i}]maskedmerge,format=rgba,split[rgba{i}][color{i}]")
        graph.append(f'[rgba{i}]alphaextract[view{i}]')
        graph.append(f"nullsrc=s={w}x{h}:r={rate},format=gray,"
                     f"geq=lum='255*{edge}',trim=end_frame=1,"
                     f"loop=loop=-1:size=1:start=0,{stamp}[fade{i}]")
        graph.append(f'[view{i}][fade{i}]blend=all_mode=multiply[mask{i}]')
        graph.append(f'[color{i}]{ink}scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[ink{i}]')
        graph.append(f'[ink{i}][mask{i}]alphamerge[rows{i}]')
        graph.append(f'[{last}][rows{i}]overlay={x}:{y}:shortest=1[page{i}]')
        last = 'page'+str(i)
    # Crop individual rounded masks from the shared clock input.
    rects = [scene.SECONDS_BAR]+[bar['rect'] for bar in camera.bars]
    width = scene.SECONDS_BAR[2]
    height = sum(r[3]+1 for r in rects)
    cmd += ['-f','rawvideo','-pixel_format','gray','-video_size',f'{width}x{height}',
            '-framerate',rate,'-i','pipe:0']
    stream = cmd.count('-i')-1
    inputs = [f'[clock{i}]' for i in range(len(rects))]
    if len(inputs)>1:
        graph.append(f'[{stream}:v]split={len(inputs)}'+''.join(inputs))
    else:
        inputs = [f'[{stream}:v]']
    offset = 0
    for i,(x,y,w,h) in enumerate(rects):
        graph.append(f'{inputs[i]}crop={w}:{h+1}:0:{offset}[fill{i}]')
        graph.append(f"color=c=0x{camera.theme.accent[1:]}:s={w}x{h+1}:r={rate}[red{i}]")
        graph.append(f"[red{i}][fill{i}]alphamerge=shortest=1[bar{i}]")
        graph.append(f"[{last}][bar{i}]overlay={x}:{y}:shortest=1[progress{i}]")
        last = f"progress{i}"
        offset += h+1
    graph.append(f'[{last}]format=yuv420p,setsar=1[v]')
    # The first frame is an IDR. Refresh columns progressively after that:
    # a single full refresh can otherwise consume four or five frame periods
    # on the paced HomeKit socket. Keep the opening picture at QP 13,
    # spending slightly fewer bits on moving regions after it.
    # Bound each slice to six 16-pixel macroblock rows (1088/16 * 6).
    # A missing fragment then costs a smaller part of a moving list on
    # decoders which can still display the surviving slices.
    cmd += ['-filter_complex',';'.join(graph),'-map','[v]','-an','-r',rate,
            '-c:v','libx264','-threads','2','-preset','veryfast','-tune','zerolatency',
            '-profile:v','high','-bf','0','-g',str(GOP),'-qp','15','-colorspace','bt709',
            '-color_primaries','bt709','-color_trc','bt709','-color_range','tv',
            '-x264-params','aud=1:repeat-headers=1:intra-refresh=1:slice-max-mbs=408:ref=1:ipratio=1.26:chroma-qp-offset=-3:scenecut=0:rc-lookahead=0:force-cfr=1']
    return cmd+['-flush_packets','1','-f','h264','pipe:1']


def transition(camera,readings):
    # Render the departing palette with the *new* data. Never reintroduce
    # a removed event, a disconnected source or private data from earlier frames.
    old = scene.palette(1-camera.theme.night)
    # Omit moving layers from both bases so they never ghost or jump.
    mid = dict(night=.5,dial=scene.mix(old.dial,camera.theme.dial,.5))
    paths = []
    for i,theme in enumerate((old,old._replace(**mid),camera.theme._replace(**mid))):
        image = scene.render(readings,[],theme,**camera.options)
        path = camera.source.with_name(f'transition-{i}.png')
        image.save(path,compress_level=1)
        paths.append(path)
    camera.transition = (time.monotonic(),paths)


async def animated(source):
    proc = await asyncio.create_subprocess_exec(*camera_command(source,time.time()),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)

    async def write_clock():
        loop = asyncio.get_running_loop()
        deadline = loop.time()
        # The raw input also clocks FFmpeg. Reuse a transparent mask when
        # the bar is hidden so the remaining animations still run at 30 fps.
        blank = None if source.bars or source.options['seconds_bar'] else clock_frame(source,0)
        while True:
            proc.stdin.write(blank if blank is not None else clock_frame(source,time.time()))
            await proc.stdin.drain()
            deadline = max(deadline+1/FPS,loop.time())
            await asyncio.sleep(deadline-loop.time())

    writer = asyncio.create_task(write_clock())
    buf = bytearray()
    try:
        while chunk := await proc.stdout.read(65536):
            buf.extend(chunk)
            while (end := buf.find(bytes.fromhex('0000000109'),5)) != -1:
                yield bytes(buf[:end])
                del buf[:end]
            if len(buf)>4*1024*1024:
                raise RuntimeError('Missing H.264 boundaries')
        raise RuntimeError('Live encoder stopped')
    finally:
        writer.cancel()
        with suppress(asyncio.CancelledError,BrokenPipeError,ConnectionResetError):
            await writer
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
        await proc.communicate()
