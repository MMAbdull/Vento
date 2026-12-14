import '../../styles/components/EventCreation.css';

export default function EditorForm({ fields, isSaved, onChange, onSave, saving, disabled, readOnly = false, error }) {
  function handleChange(event) {
    onChange(event.target.name, event.target.value);
  }

  function handleSubmit(event) {
    event.preventDefault();
    onSave();
  }

  return (
    <section className="event-creation">
      <div className="event-creation__header">
        <span className="event-creation__eyebrow">VENTO</span>

        <h2>{isSaved ? "Edit your event" : "Create your event"}</h2>

        <p>
          {isSaved
            ? "Update your event details and see your invitation change."
            : "Set up the details for your invitation."}
        </p>
      </div>

      <form className="event-creation__form" onSubmit={handleSubmit}>
        <fieldset disabled={readOnly} className="event-creation__fields">
        <div className="event-creation__field">
          <label htmlFor="eventType">Event Type</label>

          <select
            id="eventType"
            name="eventType"
            value={fields.eventType}
            onChange={handleChange}
            required
          >
            <option value="">Select event type</option>
            <option value="wedding">Wedding</option>
            <option value="engagement">Engagement</option>
            <option value="gender-reveal">Gender Reveal</option>
            <option value="birthday">Birthday</option>
            <option value="baby-shower">Baby Shower</option>
            <option value="anniversary">Anniversary</option>
            <option value="graduation">Graduation</option>
            <option value="corporate">Corporate</option>
            <option value="other">Other</option>
          </select>
        </div>

        <div className="event-creation__field">
          <label htmlFor="title">Event Title</label>

          <input
            id="title"
            name="title"
            type="text"
            placeholder="e.g. Ahmad & Sara"
            value={fields.title}
            onChange={handleChange}
            required
          />
        </div>

        <div className="event-creation__row">
          <div className="event-creation__field">
            <label htmlFor="date">Date</label>

            <input
              id="date"
              name="date"
              type="date"
              value={fields.date}
              onChange={handleChange}
              required
            />
          </div>

          <div className="event-creation__field">
            <label htmlFor="time">Time</label>

            <input
              id="time"
              name="time"
              type="time"
              value={fields.time}
              onChange={handleChange}
              required
            />
          </div>
        </div>

        <div className="event-creation__field">
          <label htmlFor="venue">Venue</label>

          <input
            id="venue"
            name="venue"
            type="text"
            placeholder="e.g. Grand Ballroom"
            value={fields.venue}
            onChange={handleChange}
            required
          />
        </div>

        <div className="event-creation__field">
          <label htmlFor="message">
            Message <span>Optional</span>
          </label>

          <textarea
            id="message"
            name="message"
            placeholder="Add a short message for your guests..."
            value={fields.message}
            onChange={handleChange}
            rows="4"
          />
        </div>

        <div className="event-creation__row">
          <div className="event-creation__field">
            <label htmlFor="language">Language</label>

            <select
              id="language"
              name="language"
              value={fields.language}
              onChange={handleChange}
            >
              <option value="en">English</option>
              <option value="ar">Arabic</option>
            </select>
          </div>

          <div className="event-creation__field">
            <label htmlFor="theme">Theme</label>

            <select
              id="theme"
              name="theme"
              value={fields.theme}
              onChange={handleChange}
            >
              <option value="classic-rose">Classic Rose</option>
            </select>
          </div>
        </div>

        </fieldset>
        {error && <p className="event-creation__error">{error}</p>}

        <button className="event-creation__submit" type="submit" disabled={disabled}>
          {saving ? 'Saving…' : isSaved ? "Save Changes" : "Create Event"}
        </button>
      </form>
    </section>
  );
}
