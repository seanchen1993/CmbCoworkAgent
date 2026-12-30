// Apply before application imports and preload processes, respecting explicit opt-outs.
process.env.CMB_ATTACHMENT_ON_DEMAND ??= "1"
