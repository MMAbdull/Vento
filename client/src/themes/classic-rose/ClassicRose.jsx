import './ClassicRose.css';

const labels = {
  en: {
    invited: "You're Invited",
    date: 'Date',
    time: 'Time',
    venue: 'Venue',
    title: 'Your invitation title',
    noDate: 'Choose a date',
    noTime: 'Choose a time',
    noVenue: 'Add your venue',
  },
  ar: {
    invited: 'أنتم مدعوون',
    date: 'التاريخ',
    time: 'الوقت',
    venue: 'المكان',
    title: 'عنوان دعوتك',
    noDate: 'اختر التاريخ',
    noTime: 'اختر الوقت',
    noVenue: 'أضف مكان المناسبة',
  },
};

function formatDate(value, language, fallback) {
  if (!value) return fallback;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly
    ? new Date(`${value}T12:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  if (dateOnly && (date.getMonth() !== Number(dateOnly[2]) - 1 || date.getDate() !== Number(dateOnly[3]))) return fallback;
  return date.toLocaleDateString(language === 'ar' ? 'ar-JO' : 'en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

export default function ClassicRose({ event, preview = false }) {
  const language = event.language === 'ar' ? 'ar' : 'en';
  const text = labels[preview ? language : 'en'];
  const formattedDate = formatDate(event.date, language, preview ? text.noDate : '—');

  return (
    <section className="classic-rose" lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'}>
      <div className="classic-rose__card">
        <div className="classic-rose__ornament">♡</div>
        <p className="classic-rose__label">{text.invited}</p>
        <h1 className="classic-rose__title">{event.title || (preview ? text.title : '')}</h1>
        <div className="classic-rose__divider"><span /><span>✦</span><span /></div>
        <div className="classic-rose__details">
          <div className="classic-rose__detail">
            <span className="classic-rose__detail-label">{text.date}</span>
            <p>{formattedDate}</p>
          </div>
          <div className="classic-rose__detail">
            <span className="classic-rose__detail-label">{text.time}</span>
            <p>{event.time || (preview ? text.noTime : '')}</p>
          </div>
          <div className="classic-rose__detail">
            <span className="classic-rose__detail-label">{text.venue}</span>
            <p>{event.venue || (preview ? text.noVenue : '')}</p>
          </div>
        </div>
        {event.message && <p className="classic-rose__message">{event.message}</p>}
      </div>
    </section>
  );
}
