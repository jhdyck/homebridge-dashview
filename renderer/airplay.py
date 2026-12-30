"""Compatibility for pyatv and srptools."""
from importlib.metadata import PackageNotFoundError, version


def install():
    try:
        if (version('pyatv'),version('srptools'))!=('0.18.0','2.0.0'):
            return
    except PackageNotFoundError:
        return

    from pyatv.auth import hap_srp
    from srptools import SRPClientSession

    # pyatv passes both arguments positionally. srptools 2.0 requires
    # the second one by name. Only adapt pyatv's HAP client import.
    if hap_srp.SRPClientSession is SRPClientSession:
        def client(context,private):
            return SRPClientSession(context,private=private)
        hap_srp.SRPClientSession = client
