import InvitationPreview from '../invitation-preview/InvitationPreview';
import RSVPResponses from '../../components/RSVPResponses';

export default function ManagedInvitation({ event }) {
  return (
    <>
      <InvitationPreview fields={event} />
      <RSVPResponses eventId={event._id} />
    </>
  );
}
