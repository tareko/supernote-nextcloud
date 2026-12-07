<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\AppInfo;

use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCA\SupernoteSync\Service\ProvisionService;

class Application extends App implements IBootstrap {
	public const APP_ID = 'supernote_sync';

	public function __construct(array $urlParams = []) {
		parent::__construct(self::APP_ID, $urlParams);
	}

	public function register(IRegistrationContext $context): void {
		// Files app-local event (dispatched by its ViewController)
		$context->registerEventListener(
			\OCA\Files\Event\LoadAdditionalScriptsEvent::class,
			\OCA\SupernoteSync\Listener\LoadFilesScript::class
		);
	}

	public function boot(IBootContext $context): void {
	}
}
