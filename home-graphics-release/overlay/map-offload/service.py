"""Map reuses the existing MotionService's ONE gate and exact CPU/GPU lease."""
def make_map_service(MotionService, command, contract, motion_service):
    if not callable(getattr(motion_service, 'acquire_gpu', None)) or not hasattr(motion_service, 'slot'):
        raise ValueError('Existing motion service with shared slot and CPU/GPU lease is required')
    service = MotionService(command, contract, motion_service.acquire_gpu)
    service.slot = motion_service.slot
    return service

def dispatch_map(handler, service, data, dispatch_motion):
    if not handler.path.startswith('/map/'):
        return False
    original = handler.path
    try:
        handler.path = '/motion/' + original[len('/map/'):]
        return dispatch_motion(handler, service, data)
    finally:
        handler.path = original
