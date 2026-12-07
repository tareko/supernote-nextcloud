/**
 * Supernote viewer — Files integration for NC 34.
 * Registers an OCA.Viewer handler for .note/.mark files; the handler's
 * component embeds the standalone viewer page in an iframe inside the
 * viewer modal (no popups, so nothing can be blocked).
 */
(function () {
	'use strict';

	function viewerUrl(fileId) {
		return OC.generateUrl('/apps/supernote_sync/viewer/{fileId}', { fileId: fileId });
	}

	function fileIdOf(file) {
		if (!file) return null;
		var candidates = [
			file.fileid,
			file.id,
			file.attributes && (file.attributes.id != null ? file.attributes.id : file.attributes['id-fileid']),
			file._attributes && (file._attributes.id != null ? file._attributes.id : file._attributes['id-fileid']),
			file.props && file.props.fileid,
		];
		for (var i = 0; i < candidates.length; i++) {
			var v = candidates[i];
			if (v != null && !isNaN(v) && Number(v) > 0) return Number(v);
		}
		return null;
	}

	// listen for the embedded viewer asking to close
	window.addEventListener('message', function (ev) {
		if (ev.data && ev.data.type === 'sns-viewer-close') {
			document.querySelectorAll('div[sns-viewer-overlay]').forEach(function (el) { el.remove(); });
		}
	});

	function registerViewerHandler() {
		var Viewer = window.OCA && window.OCA.Viewer;
		if (!Viewer || typeof Viewer.registerHandler !== 'function') return false;
		try {
			Viewer.registerHandler({
				id: 'supernote-viewer',
				mimes: ['application/x-supernote-note', 'application/x-supernote-mark'],
				component: {
					name: 'SupernoteViewerFrame',
					// the viewer framework passes `path` and `mime` props
					props: ['path', 'mime'],
					mounted: function () {
						var p = this.path || (this.$attrs && this.$attrs.path) || '';
						var wrap = document.createElement('div');
						wrap.setAttribute('sns-viewer-overlay', '1');
						wrap.style.cssText = 'position:fixed;inset:0;z-index:10000;background:#3a3a3a;';
						var frame = document.createElement('iframe');
						if (p) {
							frame.src = OC.generateUrl('/apps/supernote_sync/viewer/0')
								+ '?path=' + encodeURIComponent(p);
						} else {
							frame.srcdoc = '<body style="font-family:sans-serif;background:#3a3a3a;color:#ff9d9d;'
								+ 'padding:2em">Supernote viewer: no path provided by the viewer framework.</body>';
						}
						frame.style.cssText = 'width:100%;height:100%;border:0;display:block;';
						wrap.appendChild(frame);
						document.body.appendChild(wrap);
						// closing the NC viewer modal removes our overlay too
						var self = this;
						var cleanup = function () { wrap.remove(); };
						self._snsCleanup = cleanup;
						try { Viewer.close && Viewer.close(); } catch (e) { /* noop */ }
					},
					beforeUnmount: function () {
						if (this._snsCleanup) this._snsCleanup();
					},
					render: function () { return null; },
				},
			});
			return true;
		} catch (e) {
			console.error('supernote viewer registration failed', e);
			return false;
		}
	}

	// viewer-main.mjs may load after us — retry until it appears
	var tries = 0;
	(function tryRegister() {
		if (!registerViewerHandler() && tries++ < 40) setTimeout(tryRegister, 250);
	})();
})();
