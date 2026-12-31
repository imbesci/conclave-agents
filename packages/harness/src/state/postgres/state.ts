import type { LeaseStore, ParkStore, StepStore, SteerStore } from "../types.ts";
import { PgSteers } from "./steers.ts";

export class PgState extends PgSteers implements LeaseStore, ParkStore, StepStore, SteerStore {}
