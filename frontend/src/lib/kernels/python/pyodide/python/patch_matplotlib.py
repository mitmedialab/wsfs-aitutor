"""
Inline matplotlib for the kernel: figures are rendered to PNG and handed to
the page through `__python_web_kernel_emit_matplotlib`.

There is no window here, so this file plays the part of one. The rules it
follows are those of an ordinary desktop backend, so that course code written
for a laptop runs unmodified -- in particular interactive/animated code of the
`plt.ion(); plt.show(block=False); ...; plt.pause(t)` kind:

  * EVERY FIGURE IS ITS OWN DISPLAY. The first time a figure is shown it is
    emitted as a new output carrying a `display_id`; when it is shown again
    after it changed, it is emitted as an UPDATE of that display, which the
    page replaces in place. An animation loop is one image that changes, not a
    hundred images.

  * `show()` accepts and honors `block`. A blocking show (the default outside
    interactive mode) behaves as closing the window does on a desktop: the
    figures are drawn and then closed, so the next `plt.plot` starts a fresh
    figure instead of drawing over the last one. A non-blocking show
    (`block=False`, or anything while `plt.ion()` is on) draws and leaves the
    figures open; the caller's `fig`/`ax` keep working either way.

  * `plt.pause(t)` sends whatever changed (throttled; see `LIVE_FPS`) and
    sleeps for the rest of `t`, as it does on a desktop.

  * At the end of a run, anything that was shown and changed since is drawn
    one last time (so the final frame of an animation is never lost), and then
    every figure is closed, since the kernel is pooled and the next run must
    not inherit them.

A PROGRAM THAT ONLY PLOTS AND CALLS `plt.show()` -- no `block=`, no `ion`, no
`pause` -- gets what it always got: one image per figure, at `show()`, and
nothing at any other time. Everything else here only comes into play once a
figure is left open after being shown, which before this file allowed it was
not possible to do.

THIS FILE RUNS IN A NAMESPACE OF ITS OWN (see `patchMatplotlib` in
`modules.ts`), not in the one the student's program runs in. Functions look
their globals up where they were defined, so in a shared namespace a program
that says `time = 0` or `max = 5` -- and they do -- would break `plt.pause`
for itself and, the kernel being pooled, for every run after it.

Nothing here starts threads or subprocesses or writes files: images are
rendered into memory.
"""

import base64
import functools
import io
import itertools
import sys
import time
import types
from PIL import Image

import matplotlib
matplotlib.use('Agg')

from matplotlib import pyplot as plt
from matplotlib import _pylab_helpers
from matplotlib import image as mpl_image
from matplotlib.figure import Figure
import matplotlib.animation as animation

#: The namespace the student's program runs in, which is also where the kernel
#: puts the function that sends an image to the page.
_main = sys.modules['__main__'].__dict__

_EMIT = '__python_web_kernel_emit_matplotlib'
_HOOKS = '__python_web_kernel_matplotlib__'


def _emit_to_js(payload):
    emit = _main.get(_EMIT, None)
    if emit is None:
        return False
    emit(payload)
    return True


class _State:
    #: Most times per second `pause` sends one figure when the page replaces
    #: images in place. Frames in between are skipped, never the last one:
    #: whatever changed is sent at `show`, `close` and the end of the run. A
    #: figure that takes longer than this to draw is sent less often still, so
    #: that drawing takes at most about half of a loop's time.
    LIVE_FPS = 10.0
    #: The same, for a page that cannot replace an image and appends each one
    #: instead (see `begin_run`): a few snapshots, not a flood.
    SNAPSHOT_FPS = 0.5

    run = 0
    live_updates = True
    #: Our own `savefig` is in progress.
    rendering = False
    ids = itertools.count(1)
    #: The `FuncAnimation` waiting for `show()`, and how many frames it has.
    animation = None
    animation_frames = 0


_state = _State()


def ensure_matplotlib_patch():
    if getattr(plt.show, '_python_web_kernel', False):
        return  # already patched; patching twice would wrap the wrappers

    old_FuncAnimation = animation.FuncAnimation

    # Custom function to create and store animations
    def custom_FuncAnimation(*args, **kwargs):
        frames = kwargs.get('frames', None)

        if isinstance(frames, int):
            total = frames
        elif hasattr(frames, '__len__'):
            total = len(frames)
        elif frames is not None:
            # Estimate frame count if it's a generator (iterate over it once to count)
            total = sum(1 for _ in frames)
        else:
            raise TypeError("Unable to determine the total number of frames")

        _state.animation_frames = total
        _state.animation = old_FuncAnimation(*args, **kwargs)
        return _state.animation

    # Override FuncAnimation to capture the animation reference
    animation.FuncAnimation = custom_FuncAnimation

    _orig_close = plt.close
    _orig_figure_draw = Figure.draw

    # --------------------------------------------------------------- drawing

    def open_figures():
        return [m.canvas.figure for m in _pylab_helpers.Gcf.get_all_fig_managers()]

    def is_displayed(fig):
        return getattr(fig, '_ide_display_id', None) is not None

    def needs_display(fig):
        return (not is_displayed(fig)
                or getattr(fig, '_ide_dirty', False)
                or fig.stale)

    def drawn_buffer(fig):
        """
        The canvas's pixels, if they are exactly what `savefig` would draw.

        A loop that calls `fig.canvas.draw()` or `draw_idle()` before
        `plt.pause()` has just rendered the figure; rendering it again to send
        it would double the cost of every frame. That is only safe to skip
        when nothing has changed since, the canvas drew at the figure's own
        size and dpi, and `savefig` is not configured to produce anything
        different from the canvas -- otherwise the figure is rendered afresh.
        """
        canvas = fig.canvas
        renderer = getattr(canvas, 'renderer', None)
        rc = matplotlib.rcParams
        try:
            if (renderer is None
                    or getattr(fig, '_ide_drawn_with', None) is not renderer
                    or fig.stale
                    or not hasattr(canvas, 'buffer_rgba')
                    or renderer.dpi != fig.dpi
                    or (renderer.width, renderer.height) != canvas.get_width_height()
                    or rc['savefig.dpi'] != 'figure'
                    or rc['savefig.facecolor'] != 'auto'
                    or rc['savefig.edgecolor'] != 'auto'
                    or rc['savefig.transparent']
                    or rc['savefig.bbox'] is not None):
                return None
            return canvas.buffer_rgba()
        except Exception:
            return None

    def render_png(fig):
        buf = io.BytesIO()
        start = time.monotonic()
        _state.rendering = True
        try:
            pixels = drawn_buffer(fig)
            if pixels is not None:
                # What `savefig` does once it has drawn; see `_print_pil`.
                mpl_image.imsave(buf, pixels, format='png', origin='upper',
                                 dpi=fig.dpi)
            else:
                fig.savefig(buf, format='png')
        finally:
            _state.rendering = False
            fig._ide_render_seconds = time.monotonic() - start
        return buf.getvalue()

    def send(fig, data, outformat, width, height, live):
        """Emit `data` as the figure's display: new the first time, else an update."""
        display_id = getattr(fig, '_ide_display_id', None)
        update = display_id is not None
        if not update:
            display_id = 'matplotlib-%d-%d' % (_state.run, next(_state.ids))
            fig._ide_display_id = display_id
        fig._ide_dirty = False
        fig._ide_last_sent = time.monotonic()
        return _emit_to_js({
            'base64': base64.b64encode(data).decode('utf-8'),
            'width': int(width),
            'height': int(height),
            'format': outformat,
            'display_id': display_id,
            'update': update,
            'live': live,
        })

    def display(fig, live=False):
        """Draw `fig` and send it, unless it looks exactly as it did last time."""
        data = render_png(fig)
        digest = hash(data)
        if is_displayed(fig) and digest == getattr(fig, '_ide_digest', None):
            fig._ide_dirty = False
            return
        fig._ide_digest = digest
        # The figure's nominal size, as this has always reported it -- which
        # is the image's own size unless `savefig.dpi`/`savefig.bbox` say
        # otherwise. A page may be laying images out by it.
        width, height = fig.get_size_inches() * fig.dpi
        send(fig, data, 'png', width, height, live)

    def display_animation(fig):
        anim, total = _state.animation, _state.animation_frames
        _state.animation = None
        frames = []
        for frame in range(total):  # Iterate over all frames
            anim._step()  # Advance to the next frame
            buf = io.BytesIO()
            _state.rendering = True
            try:
                fig.savefig(buf, format='png')  # Save current frame to buffer
            finally:
                _state.rendering = False
            buf.seek(0)
            frames.append(Image.open(buf))  # Append frame as PIL Image
        gif_buf = io.BytesIO()
        frames[0].save(fp=gif_buf, format='GIF', save_all=True,
                       append_images=frames[1:], loop=0)
        width, height = frames[0].size
        fig._ide_digest = None
        send(fig, gif_buf.getvalue(), 'gif', width, height, False)
        # Drawing the frames fires the animation's own draw callbacks, which
        # mark the figure stale again; the GIF already shows all of it.
        fig.stale = False

    def flush(figures, live=False, include_undisplayed=True):
        """Send each of `figures` that changed since it was last sent."""
        now = time.monotonic()
        fps = _state.LIVE_FPS if _state.live_updates else _state.SNAPSHOT_FPS
        for fig in figures:
            if not is_displayed(fig):
                if include_undisplayed:
                    display(fig, live)
            elif needs_display(fig):
                last = getattr(fig, '_ide_last_sent', 0.0)
                wait = max(1.0 / fps, getattr(fig, '_ide_render_seconds', 0.0))
                if not live or now - last >= wait:
                    display(fig, live)

    # -------------------------------------------------------- pyplot surface

    def show(*args, block=None, **kwargs):
        """
        `plt.show`: draw every open figure that is new or has changed.

        Blocking (the default outside interactive mode) means what it does on
        a desktop once the window is closed: the figures are closed too.
        """
        if _state.animation is not None:
            display_animation(plt.gcf())
        flush(open_figures())
        if block is None:
            block = not matplotlib.is_interactive()
        if block:
            _orig_close('all')

    def pause(interval):
        """
        `plt.pause`: send what changed, at most `LIVE_FPS` times a second, and
        sleep for whatever is left of `interval`. A GUI draws during the pause
        rather than before it, so drawing time counts towards the interval.
        """
        start = time.monotonic()
        flush(open_figures(), live=True)
        remaining = interval - (time.monotonic() - start)
        if remaining > 0:
            time.sleep(remaining)

    def close(fig=None):
        """
        `plt.close`: as before, except that a figure already on screen whose
        latest changes were skipped by the throttle is drawn once more, so an
        animation that closes its figure at the end ends on its last frame
        rather than one a few steps short of it.
        """
        before = open_figures()
        result = _orig_close(fig)
        try:
            still_open = set(map(id, open_figures()))
            flush([f for f in before if id(f) not in still_open],
                  include_undisplayed=False)
        except Exception:
            # `close` never used to draw, so it must not start failing because
            # a figure cannot be drawn: the frame is lost, the close is not.
            pass
        return result

    def figure_show(self, warn=True):
        """`Figure.show`: draw this figure, leaving it open."""
        flush([self])

    @functools.wraps(_orig_figure_draw)
    def figure_draw(self, renderer, *args, **kwargs):
        # Draws exactly as before. What is added is bookkeeping: a draw that
        # was not ours -- `fig.canvas.draw()` or `draw_idle()` in a loop, a
        # `savefig` -- clears `stale`, which would otherwise be how `pause`
        # knows the picture has changed since it was sent.
        result = _orig_figure_draw(self, renderer, *args, **kwargs)
        self._ide_drawn_with = renderer
        if not _state.rendering:
            self._ide_dirty = True
        return result

    show._python_web_kernel = True

    plt.show = show
    plt.pause = pause
    plt.close = close
    Figure.show = figure_show
    Figure.draw = figure_draw

    # ------------------------------------------------------------ run hooks

    def reset():
        _state.animation = None
        _orig_close('all')
        matplotlib.interactive(False)

    def begin_run(live_updates=True):
        """
        Called by the kernel before each run. `live_updates` says whether the
        page replaces a display in place when it is updated; when it does not,
        each update arrives as one more image, so they are sent far less often.
        """
        reset()
        _state.run += 1
        _state.live_updates = bool(live_updates)

    def end_run(draw=True):
        """
        Called by the kernel after each run, whether or not it raised: draws
        whatever on screen changed after it was last drawn (and, in interactive
        mode, figures that were never explicitly shown, as a desktop would have
        displayed them), then closes everything. `draw=False` only closes: a
        run that was stopped should end now, not after one more render.
        """
        try:
            if draw:
                flush(open_figures(),
                      include_undisplayed=matplotlib.is_interactive())
        finally:
            reset()

    hooks = types.ModuleType(_HOOKS)
    hooks.begin_run = begin_run
    hooks.end_run = end_run
    hooks.state = _state
    sys.modules[_HOOKS] = hooks

    # NAMES THE STUDENT'S NAMESPACE HAS ALWAYS HAD. This file used to run in
    # that namespace, so its imports were simply there, and a program that
    # says `plt.plot(...)` without importing `plt` has been working. They stay.
    # NEVER OVER THE STUDENT'S OWN: this may run after a notebook's first cells
    # have (`needs_matplotlib.py`), and one of them may have named an `Image`.
    for name, value in (
        ('base64', base64),
        ('io', io),
        ('Image', Image),
        ('matplotlib', matplotlib),
        ('plt', plt),
        ('animation', animation),
        ('FuncAnimation', custom_FuncAnimation),
    ):
        _main.setdefault(name, value)


ensure_matplotlib_patch()
