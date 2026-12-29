import Trip from '../models/Trip.js';
import TripOrder from '../models/TripOrder.js';
import Truck from '../models/Truck.js';

// The dashboard's trip cards. They read the same records as the Trip Routes
// page (models/Trip.js), so the two screens always agree.
//
// A trip is on that page only when its vehicle has a tracker and both ends were
// picked on the map. An LR without them still counts in Finance, not here.
//
// `driverId` narrows it to one driver's trips. A route does not know its driver,
// so that goes through the operational trip linked to it.
export const tripOverview = async (owner, { now = new Date(), driverId } = {}) => {
  const scope = { owner };
  if (driverId !== undefined) {
    scope._id = { $in: await TripOrder.distinct('route', { owner, driver: driverId, route: { $ne: null } }) };
  }

  const [routes, trucks] = await Promise.all([
    // Without the drawn path, which is thousands of points per trip.
    Trip.find(scope)
      .select('device origin.name destination.name distanceKm status createdAt')
      .populate('device', 'name')
      .sort({ createdAt: -1 })
      .lean(),
    Truck.find({ owner }).select('number status device').lean()
  ]);

  const count = (status) => routes.filter((r) => r.status === status).length;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const plateByDevice = new Map(trucks.filter((t) => t.device).map((t) => [String(t.device), t.number]));

  const fleet = trucks.filter((t) => t.status !== 'Inactive');
  const out = new Set(routes.filter((r) => r.status === 'active').map((r) => String(r.device?._id)));
  const onTripNow = fleet.filter((t) => t.device && out.has(String(t.device))).length;

  return {
    trips: {
      thisMonth: routes.filter((r) => r.status !== 'cancelled' && r.createdAt >= monthStart).length,
      active: count('active'),
      status: {
        planned: count('planned'),
        active: count('active'),
        completed: count('completed'),
        cancelled: count('cancelled')
      },
      recent: routes.slice(0, 6).map((r) => ({
        _id: r._id,
        date: r.createdAt,
        origin: r.origin?.name || '',
        destination: r.destination?.name || '',
        // A tracker moved off its truck since still has its own name to show.
        vehicle: plateByDevice.get(String(r.device?._id)) || r.device?.name || '',
        distanceKm: r.distanceKm ?? null,
        status: r.status
      }))
    },
    utilisation: {
      vehicles: fleet.length,
      onTripNow,
      pct: fleet.length ? Math.round((onTripNow / fleet.length) * 100) : 0
    }
  };
};
