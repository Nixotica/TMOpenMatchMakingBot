"""Turns BMM on and off, and keeps its Elastic IP on whichever instance runs the bot.

Two entry points share this module:

- `power` is invoked by hand (Lambda console test events, or `aws lambda invoke`) with
  `{"state": "on" | "off" | "status"}`.
- `attach_on_launch` is invoked by EventBridge whenever the bot's auto scaling group
  launches an instance, and attaches the Elastic IP to it.

The Elastic IP stays allocated while the bot is off, so the bot always comes back on the
same address and bmm.skiff.dev never has to change.
"""

import logging
import os
from functools import cache
from typing import Any, Optional

import boto3
from botocore.exceptions import WaiterError

logger = logging.getLogger()
logger.setLevel(logging.INFO)


@cache
def _autoscaling() -> Any:
    return boto3.client("autoscaling")


@cache
def _ecs() -> Any:
    return boto3.client("ecs")


@cache
def _ec2() -> Any:
    return boto3.client("ec2")


def _asg_name() -> str:
    return os.environ["ASG_NAME"]


def _cluster() -> str:
    return os.environ["CLUSTER_NAME"]


def _service() -> str:
    return os.environ["SERVICE_NAME"]


def _allocation_id() -> str:
    return os.environ["EIP_ALLOCATION_ID"]


def power(event: Optional[dict], context: Any) -> dict:
    state = (event or {}).get("state")
    if state == "on":
        return turn_on()
    if state == "off":
        return turn_off()
    if state == "status":
        return status()
    raise ValueError(f'Expected {{"state": "on" | "off" | "status"}}, got {event!r}')


def attach_on_launch(event: dict, context: Any) -> dict:
    """Attaches the Elastic IP to an instance the auto scaling group just launched."""
    detail = event["detail"]
    if detail.get("AutoScalingGroupName") != _asg_name():
        # The rule only matches this group, so this is a stale group's event, such as one
        # from a group CloudFormation replaced. Attaching would steal the IP from the bot.
        logger.info("Ignoring launch in %s", detail.get("AutoScalingGroupName"))
        return {"attached": False}

    instance_id = detail["EC2InstanceId"]
    # The launch event can arrive while the instance is still pending, and an address
    # can only be associated with a running instance.
    _ec2().get_waiter("instance_running").wait(
        InstanceIds=[instance_id], WaiterConfig={"Delay": 5, "MaxAttempts": 50}
    )
    _attach(instance_id)
    return {"attached": True, "instance_id": instance_id}


def turn_on() -> dict:
    _autoscaling().update_auto_scaling_group(
        AutoScalingGroupName=_asg_name(), MinSize=1, MaxSize=1, DesiredCapacity=1
    )
    _ecs().update_service(cluster=_cluster(), service=_service(), desiredCount=1)

    # A new instance gets the address from attach_on_launch. One that is already
    # running (the bot was on, or a deploy just finished) gets it here, which keeps
    # "on" safe to repeat.
    instance_id = _in_service_instance()
    if instance_id:
        _attach(instance_id)
    else:
        logger.info(
            "No instance yet; attach_on_launch attaches the IP once one launches"
        )
    return status()


def turn_off() -> dict:
    # Stop the task first so ECS sends the bot SIGTERM and it can shut down cleanly,
    # rather than losing the instance underneath it.
    _ecs().update_service(cluster=_cluster(), service=_service(), desiredCount=0)
    try:
        _ecs().get_waiter("services_stable").wait(
            cluster=_cluster(),
            services=[_service()],
            WaiterConfig={"Delay": 10, "MaxAttempts": 18},
        )
    except WaiterError:
        logger.warning(
            "The bot's task hadn't stopped after 3 minutes; removing its instance anyway"
        )

    # MaxSize stays 1 so that turning on only has to raise the others.
    _autoscaling().update_auto_scaling_group(
        AutoScalingGroupName=_asg_name(), MinSize=0, DesiredCapacity=0
    )
    return status()


def status() -> dict:
    group = _autoscaling().describe_auto_scaling_groups(
        AutoScalingGroupNames=[_asg_name()]
    )["AutoScalingGroups"][0]
    service = _ecs().describe_services(cluster=_cluster(), services=[_service()])[
        "services"
    ][0]
    address = _ec2().describe_addresses(AllocationIds=[_allocation_id()])["Addresses"][
        0
    ]
    return {
        "instances": {
            "desired": group["DesiredCapacity"],
            "running": [
                {"id": i["InstanceId"], "state": i["LifecycleState"]}
                for i in group["Instances"]
            ],
        },
        "bot_tasks": {
            "desired": service["desiredCount"],
            "running": service["runningCount"],
        },
        "eip": {
            "public_ip": address["PublicIp"],
            "instance_id": address.get("InstanceId"),
        },
    }


def _in_service_instance() -> Optional[str]:
    group = _autoscaling().describe_auto_scaling_groups(
        AutoScalingGroupNames=[_asg_name()]
    )["AutoScalingGroups"][0]
    for instance in group["Instances"]:
        if instance["LifecycleState"] == "InService":
            return instance["InstanceId"]
    return None


def _attach(instance_id: str) -> None:
    _ec2().associate_address(
        AllocationId=_allocation_id(), InstanceId=instance_id, AllowReassociation=True
    )
    logger.info("Attached %s to %s", _allocation_id(), instance_id)
