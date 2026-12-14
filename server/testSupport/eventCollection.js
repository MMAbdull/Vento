const { isDeepStrictEqual } = require('node:util');
const { BSON, Long } = require('mongoose').mongo;
const { cell } = require('../utils/eventVersion');
const clone = value => BSON.deserialize(BSON.serialize(value), { promoteLongs: false });
const equal = (left, right) => left instanceof Date && right instanceof Date ? left.getTime() === right.getTime()
  : left?.equals ? left.equals(right) : isDeepStrictEqual(left, right);

function matches(raw, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$and') return value.every(item => matches(raw, item));
    if (key === '$or') return value.some(item => matches(raw, item));
    if (key === '$expr') {
      if (value.$and?.[0]?.$gte?.[0] === '$$NOW') {
        const now = new Date();
        return value.$and.every(item => item.$gte ? now >= item.$gte[1] : now < item.$lt[1]);
      }
      const [typeCheck, valueCheck] = value.$and;
      const name = typeCheck.$eq[0].$type.slice(1);
      const item = cell(raw, name);
      return item.type === typeCheck.$eq[1] && equal(raw[name], valueCheck.$eq[1].$literal);
    }
    if (value && Object.hasOwn(value, '$exists')) return Object.hasOwn(raw, key) === value.$exists;
    if (value?.$in) return value.$in.includes(raw[key]);
    if (value?.$lt) return raw[key] instanceof Date
      ? raw[key].getTime() < value.$lt.getTime() : String(raw[key]) < String(value.$lt);
    return equal(raw[key], value);
  });
}

// Deterministic synchronous single-document double, NOT MongoDB atomicity evidence.
class EventCollectionDouble {
  constructor(rows = []) { this.rows = rows.map(clone); this.writes = 0; this.lastOperation = null; }
  async insertOne(raw) { this.rows.push(clone(raw)); this.writes++; return { insertedId: raw._id }; }
  async findOne(filter) { const raw = this.rows.find(row => matches(row, filter)); return raw ? clone(raw) : null; }
  async findOneAndUpdate(filter, update, options) {
    this.lastOperation = { filter, update, options };
    const raw = this.rows.find(row => matches(row, filter));
    if (!raw) return null;
    if (Array.isArray(update)) {
      for (const [path, value] of Object.entries(update[0].$set)) {
        const keys = path.split('.');
        let target = raw;
        for (const key of keys.slice(0, -1)) target = target[key];
        if (value === '$$NOW') target[keys.at(-1)] = new Date();
        else if (path === 'writeRevision' && value.$add) target[keys.at(-1)] = (raw.writeRevision || Long.ZERO).add(Long.ONE);
        else throw Error('Unsupported modeled pipeline expression');
      }
      this.writes++;
      return clone(raw);
    }
    if (update.$set) Object.assign(raw, clone(update.$set));
    raw.writeRevision = (raw.writeRevision || Long.ZERO).add(update.$inc.writeRevision);
    this.writes++;
    return clone(raw);
  }
  find(filter, options = {}) {
    let values = this.rows.filter(row => matches(row, filter));
    const cursor = {
      sort() { values.sort((a, b) => b.createdAt - a.createdAt || String(b._id).localeCompare(String(a._id))); return cursor; },
      limit(limit) { values = values.slice(0, limit); return cursor; },
      async toArray() {
        return values.map(row => clone(options.projection
          ? Object.fromEntries(Object.keys(options.projection).filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])) : row));
      },
    };
    return cursor;
  }
}
module.exports = { EventCollectionDouble, matches, clone };
