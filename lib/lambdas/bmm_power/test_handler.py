from unittest.mock import MagicMock, call

import pytest
from botocore.exceptions import WaiterError

import handler

ASG = "bot-asg"
OTHER_ASG = "replaced-asg"


@pytest.fixture
def clients(monkeypatch):
    monkeypatch.setenv("ASG_NAME", ASG)
    monkeypatch.setenv("CLUSTER_NAME", "cluster")
    monkeypatch.setenv("SERVICE_NAME", "service")
    monkeypatch.setenv("EIP_ALLOCATION_ID", "eipalloc-1")

    autoscaling, ecs, ec2 = MagicMock(), MagicMock(), MagicMock()
    monkeypatch.setattr(handler, "_autoscaling", lambda: autoscaling)
    monkeypatch.setattr(handler, "_ecs", lambda: ecs)
    monkeypatch.setattr(handler, "_ec2", lambda: ec2)

    autoscaling.describe_auto_scaling_groups.return_value = {
        "AutoScalingGroups": [{"DesiredCapacity": 0, "Instances": []}]
    }
    ecs.describe_services.return_value = {
        "services": [{"desiredCount": 0, "runningCount": 0}]
    }
    ec2.describe_addresses.return_value = {"Addresses": [{"PublicIp": "44.245.60.40"}]}
    return autoscaling, ecs, ec2


def with_instances(autoscaling, *instances):
    autoscaling.describe_auto_scaling_groups.return_value = {
        "AutoScalingGroups": [
            {
                "DesiredCapacity": len(instances),
                "Instances": [
                    {"InstanceId": i, "LifecycleState": s} for i, s in instances
                ],
            }
        ]
    }


def test_on_from_off_scales_up_and_leaves_the_ip_to_the_launch_event(clients):
    autoscaling, ecs, ec2 = clients

    result = handler.power({"state": "on"}, None)

    autoscaling.update_auto_scaling_group.assert_called_once_with(
        AutoScalingGroupName=ASG, MinSize=1, MaxSize=1, DesiredCapacity=1
    )
    ecs.update_service.assert_called_once_with(
        cluster="cluster", service="service", desiredCount=1
    )
    ec2.associate_address.assert_not_called()
    assert result["eip"] == {"public_ip": "44.245.60.40", "instance_id": None}


def test_on_while_running_reattaches_the_ip_to_the_in_service_instance(clients):
    autoscaling, _, ec2 = clients
    with_instances(autoscaling, ("i-old", "Terminating"), ("i-new", "InService"))

    handler.power({"state": "on"}, None)

    ec2.associate_address.assert_called_once_with(
        AllocationId="eipalloc-1", InstanceId="i-new", AllowReassociation=True
    )


def test_off_stops_the_task_before_removing_the_instance(clients):
    autoscaling, ecs, _ = clients
    order = MagicMock()
    order.attach_mock(ecs.update_service, "update_service")
    order.attach_mock(ecs.get_waiter, "get_waiter")
    order.attach_mock(autoscaling.update_auto_scaling_group, "update_asg")

    handler.power({"state": "off"}, None)

    assert order.mock_calls[0] == call.update_service(
        cluster="cluster", service="service", desiredCount=0
    )
    assert order.mock_calls[1] == call.get_waiter("services_stable")
    assert order.mock_calls[-1] == call.update_asg(
        AutoScalingGroupName=ASG, MinSize=0, DesiredCapacity=0
    )


def test_off_still_removes_the_instance_when_the_task_is_slow_to_stop(clients):
    autoscaling, ecs, _ = clients
    ecs.get_waiter.return_value.wait.side_effect = WaiterError(
        "services_stable", "timed out", {}
    )

    handler.power({"state": "off"}, None)

    autoscaling.update_auto_scaling_group.assert_called_once_with(
        AutoScalingGroupName=ASG, MinSize=0, DesiredCapacity=0
    )


def test_off_never_touches_the_elastic_ip(clients):
    _, _, ec2 = clients

    handler.power({"state": "off"}, None)

    assert not any(
        name in ("release_address", "disassociate_address")
        for name, *_ in ec2.mock_calls
    )


def test_status_changes_nothing(clients):
    autoscaling, ecs, ec2 = clients
    with_instances(autoscaling, ("i-1", "InService"))
    ec2.describe_addresses.return_value = {
        "Addresses": [{"PublicIp": "44.245.60.40", "InstanceId": "i-1"}]
    }

    result = handler.power({"state": "status"}, None)

    autoscaling.update_auto_scaling_group.assert_not_called()
    ecs.update_service.assert_not_called()
    ec2.associate_address.assert_not_called()
    assert result == {
        "instances": {"desired": 1, "running": [{"id": "i-1", "state": "InService"}]},
        "bot_tasks": {"desired": 0, "running": 0},
        "eip": {"public_ip": "44.245.60.40", "instance_id": "i-1"},
    }


@pytest.mark.parametrize("event", [None, {}, {"state": "ON"}, {"state": "restart"}])
def test_unknown_state_is_rejected_without_changing_anything(clients, event):
    autoscaling, ecs, _ = clients

    with pytest.raises(ValueError):
        handler.power(event, None)

    autoscaling.update_auto_scaling_group.assert_not_called()
    ecs.update_service.assert_not_called()


def launch_event(asg_name):
    return {
        "source": "aws.autoscaling",
        "detail-type": "EC2 Instance Launch Successful",
        "detail": {"AutoScalingGroupName": asg_name, "EC2InstanceId": "i-launched"},
    }


def test_launch_waits_for_the_instance_to_run_then_attaches_the_ip(clients):
    _, _, ec2 = clients
    order = MagicMock()
    order.attach_mock(ec2.get_waiter, "get_waiter")
    order.attach_mock(ec2.associate_address, "associate_address")

    assert handler.attach_on_launch(launch_event(ASG), None) == {
        "attached": True,
        "instance_id": "i-launched",
    }

    ec2.get_waiter.assert_called_once_with("instance_running")
    ec2.get_waiter.return_value.wait.assert_called_once_with(
        InstanceIds=["i-launched"], WaiterConfig={"Delay": 5, "MaxAttempts": 50}
    )
    assert order.mock_calls[-1] == call.associate_address(
        AllocationId="eipalloc-1", InstanceId="i-launched", AllowReassociation=True
    )


def test_launch_in_another_group_leaves_the_ip_alone(clients):
    _, _, ec2 = clients

    assert handler.attach_on_launch(launch_event(OTHER_ASG), None) == {
        "attached": False
    }

    ec2.associate_address.assert_not_called()
