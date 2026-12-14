import { useEffect, useState } from 'react';
import { usePublishWorkflow } from './usePublishWorkflow';
import PublishDialog from './PublishDialog';
import '../../styles/components/EventPreview.css';

export default function OwnerActions({ event, onSave }) {
  const workflow = usePublishWorkflow();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/invite/${event.publication?.eventType || event.eventType}/${event.slug}`);
      setCopied(true);
    } catch { setCopyError('Failed to copy the link. Please try again.'); }
  }

  return <section className="event-preview" aria-label="Invitation owner actions">
    {['draft', 'unpublished', 'published'].includes(event.status) && <button type="button" className="event-preview__publish-button"
      disabled={workflow.blocked} onClick={() => workflow.verify()}>{workflow.checking ? 'Checking saved version…' : event.status === 'published' ? 'Publish Updates' : 'Publish Event'}</button>}
    {event.status === 'published' && <div className="event-preview__published">
      <p>Event Published!</p>
      <a href={`/invite/${event.publication?.eventType || event.eventType}/${event.slug}`} target="_blank" rel="noreferrer">View public invitation</a>
      <button type="button" onClick={copyLink}>{copied ? 'Link Copied!' : 'Copy Link'}</button>
    </div>}
    {(workflow.error || copyError) && <p role="alert">{workflow.error || copyError}</p>}
    <PublishDialog workflow={workflow} onSave={onSave} />
  </section>;
}
