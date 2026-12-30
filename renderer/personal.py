"""Read-only display projection from a paired device. No Apple credentials."""
from datetime import datetime
import time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Title = Annotated[str,StringConstraints(strip_whitespace=True,min_length=1,max_length=160,pattern=r'^[^\x00-\x1f]+$')]


class Event(BaseModel):
    model_config = ConfigDict(extra='forbid',strict=True)
    title: Title
    source: Literal['personal','work']
    start: int = Field(ge=0,le=32503680000)
    end: int = Field(ge=0,le=32503680000)
    all_day: bool = False
    # The Mac sends only calendars visible now. Expire them on the dashboard
    # even if the Mac sleeps or loses network access before the next sync.
    visible_until: int | None = Field(default=None,ge=0,le=32503680000)

    @model_validator(mode='after')
    def check_end(self):
        if self.end<self.start:
            raise ValueError('Invalid event range')
        return self


class Snapshot(BaseModel):
    model_config = ConfigDict(extra='forbid',strict=True)
    groceries: list[Title] | None = Field(max_length=200)
    events: list[Event] | None = Field(max_length=200)


class Feed:
    def __init__(self):
        self.latest = None

    def push(self,raw):
        self.latest = Snapshot.model_validate_json(raw),time.monotonic()

    def read(self,widget,now):
        latest = self.latest
        if not latest:
            return None,'Awaiting sync'
        snapshot,received = latest
        age = time.monotonic()-received
        if age>=21600:
            return None,'Sync offline'
        status = 'Delayed' if age>=300 else 'Current'
        if widget.kind=='groceries':
            if snapshot.groceries is None:
                return None,'List unavailable'
            return snapshot.groceries,status
        if snapshot.events is None:
            return None,'Calendar unavailable'
        work = any(window.matches(now) for window in widget.work)
        rows = []
        timestamp = now.timestamp()
        for event in sorted(snapshot.events,key=lambda e:(e.start,not e.all_day)):
            if event.visible_until is not None and timestamp>=event.visible_until:
                continue
            if event.source=='work' and not work:
                continue
            end = event.end if event.end>event.start else event.start+60
            if end<=timestamp:
                continue
            start = datetime.fromtimestamp(event.start,now.tzinfo)
            day = (start.date()-now.date()).days
            prefix = '' if day<=0 else 'Tomorrow · ' if day==1 else start.strftime('%a %d · ')
            when = 'All day' if event.all_day else start.strftime('%I:%M %p').lstrip('0')
            if day<0 and not event.all_day:
                when = 'Ongoing'
            active = not event.all_day and event.start<=timestamp<event.end
            rows.append((prefix+when,event.title,event.source,active))
        return dict(rows=rows,work=work),status
