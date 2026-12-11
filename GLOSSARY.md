# Network monitoring

The Beryl monitors its own activity and connection. It does not measure mains power.

## Language

**Router heartbeat**:
A saved observation that shows the Beryl was running at the time of the observation.

**Restart window**:
The interval between the last heartbeat of one Beryl boot and the next known boot time. It is not a measure of downtime.
_Avoid_: Power outage, outage duration

**Mains outage**:
An interval when an independent monitor confirms that mains power is absent.

**Suspected power outage**:
A restart window long enough to suggest loss of power, without a mains measurement.

**Service window**:
A declared interval for planned work that can interrupt power or the network. It is not a measurement of downtime.
