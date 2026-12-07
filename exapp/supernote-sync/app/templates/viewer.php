<?php
/** @var array $_ */ ?>
<!DOCTYPE html>
<html>
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Supernote Viewer</title>
	<style>
		html, body { margin: 0; height: 100%; background: #3a3a3a; color: #ddd;
			font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; }
		#sns-toolbar { position: fixed; top: 0; left: 0; right: 0; height: 44px;
			background: #242424; display: flex; align-items: center; gap: 8px;
			padding: 0 12px; z-index: 10; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
		#sns-toolbar .title { flex: 1; white-space: nowrap; overflow: hidden;
			text-overflow: ellipsis; font-size: 13px; }
		#sns-toolbar button { background: #3d3d3d; color: #ddd; border: 1px solid #555;
			border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
		#sns-toolbar button:hover:not(:disabled) { background: #4d4d4d; }
		#sns-toolbar button:disabled { opacity: .4; cursor: default; }
		#sns-toolbar .page-ind { min-width: 70px; text-align: center; font-size: 13px; }
		#sns-toolbar .toggle { display: inline-flex; align-items: center; gap: 4px;
			font-size: 12px; cursor: pointer; user-select: none; }
		#sns-stage { position: absolute; top: 44px; bottom: 0; left: 0; right: 0;
			overflow: auto; text-align: center; }
		.page-wrap { position: relative; display: inline-block; margin: 20px auto;
			box-shadow: 0 2px 12px rgba(0,0,0,.6); }
		.page-wrap canvas { display: block; }
		.page-wrap canvas.overlay { position: absolute; top: 0; left: 0;
			pointer-events: none; }
		#sns-msg { position: absolute; top: 60px; left: 0; right: 0; text-align: center;
			color: #ff9d9d; font-size: 14px; }
	</style>
</head>
<body>
	<div id="sns-toolbar">
		<span class="title" id="sns-title">Supernote</span>
		<label class="toggle" id="sns-toggle-ink" title="Handwriting layers">
			<input type="checkbox" id="sns-ink" checked> Ink
		</label>
		<label class="toggle" id="sns-toggle-hl" title="Highlights from .mark">
			<input type="checkbox" id="sns-hl" checked> Highlights
		</label>
		<button id="sns-prev">&#8592;</button>
		<span class="page-ind" id="sns-page">– / –</span>
		<button id="sns-next">&#8594;</button>
		<button id="sns-close" title="Close">Close</button>
	</div>
	<div id="sns-stage"></div>
	<div id="sns-msg"></div>
	<input type="hidden" id="sns-file-id" value="<?php echo (int)$_['file_id']; ?>">
</body>
</html>
