-- fleet_timeline.sql — every ExoPhone together, in 15-minute buckets over the last 24 hours, next to the
-- same 24 hours one week earlier. Drives the fleet chart and the fleet-wide outage banner.
-- Same source and leg as number_health.sql; "dials" leaves out calls our agent cancelled.

with cfg as (
  select now() at time zone 'Asia/Kolkata' as now_ist
),
legs as (
  select l.start_time::timestamp as ts, l.status, l.exo_phone
  from exotel_legs_details l, cfg
  where l.origin = 'outbound-dial'
    and (   l.start_time >= to_char(cfg.now_ist - interval '24 hours', 'YYYY-MM-DD HH24:MI:SS')
         or (    l.start_time >= to_char(cfg.now_ist - interval '8 days', 'YYYY-MM-DD HH24:MI:SS')
             and l.start_time <  to_char(cfg.now_ist - interval '7 days', 'YYYY-MM-DD HH24:MI:SS')))
),
x as (
  select ts >= cfg.now_ist - interval '24 hours' as cur,
         case when ts >= cfg.now_ist - interval '24 hours' then ts else ts + interval '7 days' end as at,
         status, exo_phone
  from legs, cfg
)
select
  to_char(date_trunc('hour', at) + floor(extract(minute from at) / 15) * interval '15 minutes',
          'YYYY-MM-DD HH24:MI')                                   as bucket,
  count(*) filter (where cur and status <> 'canceled')           as dials,
  count(*) filter (where cur and status = 'completed')           as answered,
  count(*) filter (where cur and status = 'failed')              as failed,
  count(*) filter (where cur and status = 'busy')                as busy,
  count(distinct exo_phone) filter (where cur)                   as active_numbers,
  count(*) filter (where not cur and status <> 'canceled')       as dials_week_ago,
  count(*) filter (where not cur and status = 'completed')       as answered_week_ago,
  count(*) filter (where not cur and status = 'failed')          as failed_week_ago
from x
group by 1
order by 1
