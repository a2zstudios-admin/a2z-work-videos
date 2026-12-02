# A2Z Studios — work feed videos

Web copies of the videos shown on https://a2zstudioss.com/ar/work (1080p and 720p MP4 + JPG covers), attached to the releases **work-v1**, **work-v2**, …
The website downloads each file once and serves it from its own server.

## How the page fills itself

1. The team delivers a video to a client from A2Z OPS (the task's «سلّم العميل»).
2. Two days later (the client posts it first), OPS puts it in the «شغلنا» queue — unless the client is marked «مش موافق».
3. The **work-feed** workflow (`.github/workflows/work-feed.yml` → `scripts/work-feed.mjs`) asks OPS for the next video,
   makes the web copies with ffmpeg (Full HD, 720p, a cover) and attaches them to the newest release with room
   (a release holds 1,000 files; a new `work-vN` is made when one fills up). It is scheduled every 20 minutes, but GitHub
   fires that schedule only now and then, so a run that ends with videos still waiting starts the next run itself; the
   chain stops when OPS has nothing left.
4. OPS checks the three files are really on the release, then the website shows the video in its branch's feed
   (its kind and the booking button come from the service the client booked).

OPS knows a run is this workflow from GitHub's signed OpenID Connect token: no password or key is stored anywhere.
The run logs are public, so they show video ids and numbers only — never a file or client name.

When the owner marks a client «مش موافق» in OPS («المحتوى» → «الموقع»), their videos leave the page at once and the next run
deletes their files from the release.

To pause: OPS «المحتوى» → «الموقع» → «وقّف الفيديوهات الجديدة», or here Actions → work-feed → Disable workflow.
