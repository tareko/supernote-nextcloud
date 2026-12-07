<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\JSONResponse;
use OCP\IGroupManager;
use OCP\IRequest;
use OCP\IConfig;
use OCP\IUserSession;

/**
 * Settings endpoints consumed by the settings JS.
 * The protocol service itself lives in the companion container; this app
 * only surfaces its status + the credentials to type into the Manta.
 */
class SettingsController extends Controller {
	public function __construct(
		IRequest $request,
		private IConfig $config,
		private IUserSession $userSession,
		private IGroupManager $groupManager,
	) {
		parent::__construct('supernote_sync', $request);
	}

	/** Both endpoints expose/modify service credentials: admins only. */
	private function isAdmin(): bool {
		$user = $this->userSession->getUser();
		return $user !== null
			&& $this->groupManager->isAdmin($user->getUID());
	}

	/** GET /apps/supernote_sync/settings */
	public function load(): JSONResponse {
		if (!$this->isAdmin()) {
			return new JSONResponse(['error' => 'Forbidden'], Http::STATUS_FORBIDDEN);
		}
		// Device-facing gateway: dedicated vhost routing /api + /socket.io to
		// the service (not this Nextcloud host). Admin-configurable.
		$mantaUrl = $this->config->getAppValue('supernote_sync', 'gateway_url', 'https://sn.example.org');

		// The companion container is reachable by NC via the docker network
		// (service name "sync"). In single-container test setups the admin
		// can override with the 'service_url' app setting.
		$serviceUrl = $this->config->getAppValue('supernote_sync', 'service_url', 'http://sync:19080');
		$adminToken = $this->config->getAppValue('supernote_sync', 'admin_token', '');

		$healthy = false;
		$accounts = [];
		try {
			$ch = curl_init($serviceUrl . '/admin/accounts');
			curl_setopt_array($ch, [
				CURLOPT_RETURNTRANSFER => true,
				CURLOPT_HTTPHEADER => ['X-Admin-Token: ' . $adminToken],
				CURLOPT_TIMEOUT => 3,
			]);
			$body = curl_exec($ch);
			$code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
			if ($body) {
				$decoded = json_decode($body, true);
				if (is_array($decoded) && isset($decoded['accounts'])) {
					$healthy = ($code === 200);
					$accounts = $decoded['accounts'];
				}
			}
		} catch (\Throwable $e) {
			$healthy = false;
		}

		return new JSONResponse([
			'gateway_url' => $mantaUrl,
			'service_healthy' => $healthy,
			'service_url' => $serviceUrl,
			'accounts' => $accounts,
			'notes' => [
				'On the Manta: Settings → Security & Privacy → Private Cloud → set the URL to the gateway URL above.',
				'Account = the Manta account email; password = the same password used for that account.',
				'Notes land in Nextcloud under the storage user\'s "Supernote" folder (per-account subfolder).',
			],
		]);
	}

	/** POST /apps/supernote_sync/settings {service_url?, admin_token?, public_scheme?} */
	public function save($service_url = null, $admin_token = null, $public_scheme = null): JSONResponse {
		if (!$this->isAdmin()) {
			return new JSONResponse(['error' => 'Forbidden'], Http::STATUS_FORBIDDEN);
		}
		foreach (['service_url', 'admin_token', 'public_scheme'] as $key) {
			if ($$key !== null && $$key !== '') {
				$this->config->setAppValue('supernote_sync', $key, (string)$$key);
			}
		}
		return new JSONResponse(['success' => true]);
	}
}
