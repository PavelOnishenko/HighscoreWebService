export const fields = {
  id: 'integer',
  event_name: 'text',
  occurred_at: 'timestamp',
  received_at: 'timestamp',
  session_id: 'text',
  run_id: 'text',
  game_version: 'text',
  platform: 'text',
  device_class: 'text',
  language: 'text',
  properties: 'json'
};
export const columns = Object.keys(fields);

export function projection(name) {
  switch (fields[name]) {
    case 'timestamp':
      return `to_char(${name} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${name}`;
    case 'json':
      return `jsonb_pretty(${name}) AS ${name}`;
    default:
      return name;
  }
}
