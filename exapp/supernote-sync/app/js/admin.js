/**
 * Supernote Sync — admin settings panel.
 * Fetches live status from the app's settings controller and renders it.
 */
(function () {
	'use strict';

	function token() {
		return (typeof getNextcloudRequestToken === 'function')
			? getNextcloudRequestToken()
			: (window.OC && OC.requestToken) || '';
	}

	function el(tag, attrs, children) {
		var node = document.createElement(tag);
		attrs = attrs || {};
		Object.keys(attrs).forEach(function (k) {
			if (k === 'text') { node.textContent = attrs[k]; }
			else if (k === 'class') { node.className = attrs[k]; }
			else { node.setAttribute(k, attrs[k]); }
		});
		(children || []).forEach(function (c) {
			if (c === null || c === undefined || c === '') { return; }
			if (typeof c === 'string') { node.appendChild(document.createTextNode(c)); }
			else { node.appendChild(c); }
		});
		return node;
	}

	function render(root, data) {
		root.innerHTML = '';

		var gateway = el('p', {}, [
			el('strong', { text: 'Gateway URL for the Manta: ' }),
			el('code', { text: data.gateway_url || '—' }),
		]);
		root.appendChild(gateway);
		root.appendChild(el('p', { class: 'settings-hint', text: 'On the tablet: Settings → Security & Privacy → Private Cloud → enter the gateway URL above. Account = the Manta account email, password unchanged.' }));

		var badge = data.service_healthy
			? el('span', { class: 'verify', text: ' Service healthy' })
			: el('span', { class: 'warning', text: ' Service unreachable at ' + (data.service_url || '?') });
		root.appendChild(el('p', {}, [el('strong', { text: 'Companion service:' }), badge]));

		root.appendChild(el('h3', { text: 'Device accounts' }));
		if ((data.accounts || []).length === 0) {
			root.appendChild(el('p', { class: 'settings-hint', text: 'No accounts provisioned yet. The service seeds the default account on first start; see the container logs.' }));
		} else {
			var list = el('ul', { class: 'supernote-accounts' });
			data.accounts.forEach(function (a) {
				list.appendChild(el('li', {}, [el('code', { text: a.email || a.id }),
					(a.user_name ? ' — ' + a.user_name : '')]));
			});
			root.appendChild(list);
		}
		root.appendChild(el('p', { class: 'settings-hint', text: 'Synced notes appear in Nextcloud Files under the "supernote" storage user, in Supernote/<account>/.' }));

		var h = el('h3', { text: 'Advanced' });
		root.appendChild(h);
		var form = el('form', { id: 'supernote-sync-advanced' });

		function field(labelText, name, value, isPassword) {
			var p = el('p', {});
			var id = 'supernote-sync-' + name;
			var label = el('label', { for: id, text: labelText + ' ', style: 'display:block;' });
			var input = el('input', {
				id: id, name: name, type: isPassword ? 'password' : 'text',
				value: value || '', autocomplete: 'off',
				size: '60', style: 'width:100%;max-width:560px;box-sizing:border-box;',
			});
			label.appendChild(input);
			p.appendChild(label);
			return p;
		}

		form.appendChild(field('Service URL', 'service_url', data.service_url, false));
		form.appendChild(field('Admin token', 'admin_token', '', true));
		var btn = el('button', { class: 'button', type: 'submit', text: 'Save' });
		form.appendChild(btn);
		var msg = el('span', { class: 'supernote-save-msg' });
		form.appendChild(msg);

		form.addEventListener('submit', function (e) {
			e.preventDefault();
			var body = {};
			['service_url', 'admin_token'].forEach(function (k) {
				var v = form.elements[k].value;
				if (v) { body[k] = v; }
			});
			fetch(OC.generateUrl('/apps/supernote_sync/settings'), {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'requesttoken': token() },
				credentials: 'same-origin',
				body: JSON.stringify(body),
			}).then(function (r) {
				msg.textContent = r.ok ? ' Saved — reloading…' : ' Save failed (' + r.status + ')';
				if (r.ok) { setTimeout(function () { window.location.reload(); }, 800); }
			}).catch(function () { msg.textContent = ' Save failed'; });
		});
		root.appendChild(form);
	}

	document.addEventListener('DOMContentLoaded', function () {
		var root = document.getElementById('supernote-sync-admin');
		if (!root) { return; }

		fetch(OC.generateUrl('/apps/supernote_sync/settings'), {
			headers: { 'requesttoken': token() },
			credentials: 'same-origin',
		}).then(function (r) {
			if (!r.ok) { throw new Error('HTTP ' + r.status); }
			return r.json();
		}).then(function (data) { render(root, data); })
			.catch(function (e) {
				root.innerHTML = '';
				root.appendChild(el('p', { class: 'warning', text: 'Failed to load Supernote Sync status: ' + e.message }));
			});
	});
})();
