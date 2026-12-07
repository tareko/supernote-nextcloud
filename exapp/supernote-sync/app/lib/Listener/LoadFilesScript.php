<?php
declare(strict_types=1);

namespace OCA\SupernoteSync\Listener;

use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Util;

/** Adds the Files-app action script (viewer entry points). */
class LoadFilesScript implements IEventListener {
	public function handle(Event $event): void {
		Util::addScript('supernote_sync', 'files-action');
	}
}
